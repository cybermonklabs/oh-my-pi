/**
 * Rows of an unconfirmed key on a SQL store that takes receipts. The index holds each key, present or absent, as a
 * confirmed observation or with an unconfirmed mark, and never answers an unconfirmed key as confirmed: `statSync`,
 * `existsSync` and `exists` throw a typed `SessionIndexUnconfirmedError` for it. One row per class of caller of those
 * reads, and seven rows for single callers that leave such a key out or must not take it as gone.
 *
 * A key is made unconfirmed the real way: a write of it whose answer is lost while its settle is blocked, so the
 * request is ambiguous and the index marks the key. Each row checks what one caller does with the typed
 * `SessionIndexUnconfirmedError`, beside a control that shows the row can fail (the key absent, or settled).
 *
 * - The reads: `statSync`, `existsSync` and `exists` throw the typed error for an unconfirmed key.
 * - Class `existsReconciled`, which the async existence callers use (it reconciles the path, asks again, and throws
 *   only while a request of the key is still ambiguous): the manager's `isSessionOnDisk` rejects while the request is
 *   ambiguous; once it settled, a reconcile and a second ask answer.
 * - Class `persistenceView`: `"unknown"` for an unconfirmed key.
 * - Class refreshing view read: the view's typed error is "not in the view", and the read goes by key.
 * - Class `statReconciled`: the load rows in `sql-chain9-manager.test.ts`.
 * - Rows of single callers: `sessionsInProjectDirs` and `listStoredSubSessions` leave an unconfirmed key out; the
 *   orphaned-backup recovery counts an unconfirmed primary as present; `listArtifactDirs` lets the typed error go up
 *   (the clear removes nothing in that pass); the backup recovery leaves out a primary whose newest backup is
 *   unconfirmed; `hasExactSessionId` lets the typed error go up (the resolve fails until the settle decides); the
 *   tombstone removal, through `existsReconciled`, clears a kill marker that settled present.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearArtifactCache } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	recoverOrphanedBackups,
	resolveExplicitSessionId,
	SessionIdError,
	sessionFilesForIdPrefix,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	type SessionStorage,
	SessionWriteNotSentError,
	SessionWriteOutcomeUnknownError,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexUnconfirmedError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import type {
	SqlSessionStorage,
	SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { listTranscriptTree } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { listSubSessionFiles } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { holdTemporaryArtifacts } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { getSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { answerOf, faulted, journalWrite, receipts, requestIds } from "./sql-chain9-fixture";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

const OPTIONS = { suppressBreadcrumb: true } as const;

/** A canonical session id, from `n`. */
function sessionId(n: number): string {
	return `01a1f900-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** The error's name, or "ok". */
function nameOf(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => (error instanceof Error ? error.name : String(error)),
	);
}

/** The typed error's name when `call` throws it, else what it answered. */
function syncName(call: () => unknown): string {
	try {
		return String(call());
	} catch (error) {
		return error instanceof Error ? error.name : String(error);
	}
}

/**
 * A store on `db` that holds `file` as unconfirmed: a write of `text` there commits (or, with `rollBack`, rolls back)
 * and loses its answer while its settle is blocked. `settle()` lets the settle run and settles the request by its id;
 * the key stays marked until a read started after that ({@link SessionStorage.reconcile}).
 */
async function unconfirmedStore(
	db: LeaseDb,
	adapter: SqlSessionStorageAdapter,
	file: string,
	text: string,
	before?: (store: SqlSessionStorage) => Promise<void>,
	rollBack = false,
) {
	const { store, fault } = await faulted(db, adapter, file);
	await before?.(store);
	fault.armed = true;
	fault.rollBack = rollBack;
	fault.blockSettle = true;
	const written = await answerOf(store.writeText(file, text));
	if (written.answer !== SessionWriteOutcomeUnknownError.name) {
		throw new Error(`UNKNOWN: the write of ${file} did not end unknown (${written.answer})`);
	}
	if (syncName(() => store.existsSync(file)) !== SessionIndexUnconfirmedError.name) {
		throw new Error(`UNKNOWN: ${file} is not unconfirmed`);
	}
	const settle = async (): Promise<void> => {
		fault.blockSettle = false;
		await store.settleRequests!([file]);
	};
	return { store, fault, settle };
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`Unconfirmed keys (${adapter})`, () => {
		it("statSync, existsSync and exists throw SessionIndexUnconfirmedError for an unconfirmed key; after the settle and a reconcile they answer", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const file = db.dir.join("sessions", "-u1-", `2026-12-31T00-00-00-000Z_${sessionId(1)}.jsonl`);
			const { store, settle } = await unconfirmedStore(db, adapter, file, transcript(sessionId(1), "u1", "/u1"));
			const before = [
				syncName(() => store.statSync(file).size),
				syncName(() => store.existsSync(file)),
				await nameOf(store.exists(file)),
			];
			await settle();
			const settledOnly = syncName(() => store.existsSync(file));
			await store.reconcile!([file]);
			expect({ before, settledOnly, after: syncName(() => store.existsSync(file)) }).toEqual({
				before: Array(3).fill(SessionIndexUnconfirmedError.name),
				// The settle marks the key; only a read started after it confirms it.
				settledOnly: SessionIndexUnconfirmedError.name,
				after: "true",
			});
		}, 60_000);

		it("Async existence callers, through existsReconciled: isSessionOnDisk rejects with the typed error while the request is ambiguous, and answers true once it settled", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const { store, fault } = await faulted(db, adapter, "");
			const manager = SessionManager.create(db.dir.path(), db.dir.join("q1"), store, OPTIONS);
			manager.appendMessage(userTurn("the first turn"));
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile()!;
			fault.match = journalWrite(file);
			fault.armed = true;
			fault.blockSettle = true;
			manager.appendMessage(userTurn("the turn whose answer is lost"));
			await manager.flush().catch(() => undefined);
			const whileAmbiguous = await nameOf(manager.isSessionOnDisk());
			const view = manager.persistenceView();
			fault.blockSettle = false;
			await store.settleRequests!([file]);
			const settled = await manager.isSessionOnDisk();
			await manager.close().catch(() => undefined);
			expect({ whileAmbiguous, view, settled }).toEqual({
				whileAmbiguous: SessionIndexUnconfirmedError.name,
				// Class persistenceView: an unconfirmed key answers "unknown".
				view: "unknown",
				settled: true,
			});
		}, 60_000);

		for (const key of ["unconfirmed", "confirmed"] as const) {
			it(`Refreshing view read, which takes the typed error as "not in the view": a refreshing load of a ${key} key reads it by key${key === "confirmed" ? " (control)" : ""}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const file = db.dir.join("sessions", "-view-", `2026-12-31T00-00-00-000Z_${sessionId(2)}.jsonl`);
				// The key the view holds at its first write's size; the rewrite, whose answer is lost, is what the store holds.
				const writeFirst = async (store: SqlSessionStorage) => {
					await store.writeText(file, transcript(sessionId(2), "the first turn", "/v"));
					await store.drain();
				};
				const rewritten = transcript(sessionId(2), "the stored turn", "/v");
				let store: SqlSessionStorage;
				if (key === "unconfirmed") {
					store = (await unconfirmedStore(db, adapter, file, rewritten, writeFirst)).store;
				} else {
					store = (await faulted(db, adapter, file)).store;
					await writeFirst(store);
					await store.writeText(file, rewritten);
					await store.drain();
				}
				const viewSize = syncName(() => store.statSync(file).size);
				const loaded = await loadSessionFile(file, store, { refresh: true });
				const text = JSON.stringify(loaded.entries);
				expect({
					viewSize: viewSize === SessionIndexUnconfirmedError.name ? viewSize : "a size",
					sourceSize: loaded.sourceSize,
					stored: text.includes("the stored turn"),
					first: text.includes("the first turn"),
				}).toEqual({
					viewSize: key === "unconfirmed" ? SessionIndexUnconfirmedError.name : "a size",
					sourceSize: Buffer.byteLength(rewritten),
					stored: true,
					first: false,
				});
			}, 60_000);
		}

		for (const owner of ["unconfirmed", "absent"] as const) {
			it(`sessionsInProjectDirs leaves an unconfirmed key out: a file in a directory whose <name>.jsonl is ${owner} is ${owner === "absent" ? "listed (control)" : "left out of the pass, with no error"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const root = db.dir.join("sessions");
				const ownerFile = path.join(root, `2026-12-31T00-00-00-000Z_${sessionId(3)}.jsonl`);
				const child = path.join(
					root,
					`2026-12-31T00-00-00-000Z_${sessionId(3)}`,
					`2026-12-31T00-00-01-000Z_${sessionId(4)}.jsonl`,
				);
				const writeChild = async (store: SqlSessionStorage) => {
					await store.writeText(child, transcript(sessionId(4), "child", "/c"));
					await store.drain();
				};
				const store =
					owner === "unconfirmed"
						? (
								await unconfirmedStore(
									db,
									adapter,
									ownerFile,
									transcript(sessionId(3), "owner", "/o"),
									writeChild,
								)
							).store
						: (await faulted(db, adapter, ownerFile)).store;
				if (owner === "absent") await writeChild(store);
				const found = await nameOrValue(
					sessionFilesForIdPrefix(sessionId(4).slice(0, 8), db.dir.join("sessions", "-elsewhere-"), store, root),
				);
				expect(found).toEqual(owner === "unconfirmed" ? { local: [], others: [] } : { local: [], others: [child] });
			}, 60_000);
		}

		for (const marker of ["unconfirmed", "absent", "present"] as const) {
			it(`listStoredSubSessions leaves an unconfirmed key out: a subagent whose kill marker is ${marker} is ${marker === "unconfirmed" ? "left out of the listing" : marker === "absent" ? "listed, not aborted (control)" : "listed, aborted (control)"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const parent = db.dir.join("sessions", "-sub-", `2026-12-31T00-00-00-000Z_${sessionId(5)}.jsonl`);
				const child = path.join(parent.slice(0, -".jsonl".length), "Worker.jsonl");
				const tombstone = getAgentTombstonePath(child);
				const writeBoth = async (store: SqlSessionStorage) => {
					await store.writeText(parent, transcript(sessionId(5), "parent", "/p"));
					await store.writeText(child, transcript(sessionId(6), "worker", "/p"));
					await store.drain();
				};
				let store: SqlSessionStorage;
				if (marker === "unconfirmed") {
					store = (await unconfirmedStore(db, adapter, tombstone, "", writeBoth)).store;
				} else {
					store = (await faulted(db, adapter, tombstone)).store;
					await writeBoth(store);
					if (marker === "present") {
						await store.writeText(tombstone, "");
						await store.drain();
					}
				}
				const listed = await listSubSessionFiles(parent, { storage: store });
				expect(listed.map(entry => ({ file: entry.file, aborted: entry.aborted }))).toEqual(
					marker === "unconfirmed" ? [] : [{ file: child, aborted: marker === "present" }],
				);
			}, 60_000);
		}

		for (const primary of ["unconfirmed", "absent"] as const) {
			it(`Orphaned-backup recovery counts an unconfirmed primary as present: a backup of a primary that is ${primary} is ${primary === "unconfirmed" ? "not promoted over it" : "promoted (control)"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const dir = db.dir.join("sessions", "-backup-");
				const file = path.join(dir, `2026-12-31T00-00-00-000Z_${sessionId(7)}.jsonl`);
				const backup = `${file}.1700000000000.bak`;
				const writeBackup = async (store: SqlSessionStorage) => {
					await store.writeText(backup, transcript(sessionId(7), "the backup", "/b"));
					await store.drain();
				};
				const store =
					primary === "unconfirmed"
						? (
								await unconfirmedStore(
									db,
									adapter,
									file,
									transcript(sessionId(7), "the primary", "/b"),
									writeBackup,
								)
							).store
						: (await faulted(db, adapter, file)).store;
				if (primary === "absent") await writeBackup(store);
				await recoverOrphanedBackups(dir, store);
				await store.drain().catch(() => undefined);
				const row = await db.row(file);
				expect({
					backupKept: (await db.row(backup)) !== undefined,
					primary: row?.content.includes("the backup"),
				}).toEqual(
					primary === "unconfirmed" ? { backupKept: true, primary: false } : { backupKept: false, primary: true },
				);
			}, 60_000);
		}

		for (const newest of ["unconfirmed", "confirmed"] as const) {
			it(`Backup recovery takes an unconfirmed backup as a transient fault, never as gone: an absent primary whose newest backup is ${newest} ${newest === "unconfirmed" ? "is left out of the pass: no older backup is promoted" : "gets its newest backup (control)"}`, async () => {
				await using db = await openLeaseDb(adapter, url!);
				const dir = db.dir.join("sessions", "-backups-");
				const file = path.join(dir, `2026-12-31T00-00-00-000Z_${sessionId(8)}.jsonl`);
				const older = `${file}.1700000000000.bak`;
				const newer = `${file}.1700000000001.bak`;
				// Both backups are stored and listed; the newer one's rewrite, whose answer is lost, makes it unconfirmed.
				const writeBoth = async (store: SqlSessionStorage) => {
					await store.writeText(older, transcript(sessionId(8), "the older backup", "/b"));
					await store.writeText(newer, transcript(sessionId(8), "the newer backup", "/b"));
					await store.drain();
				};
				const rewrite = transcript(sessionId(8), "the newer backup, rewritten", "/b");
				const store =
					newest === "unconfirmed"
						? (await unconfirmedStore(db, adapter, newer, rewrite, writeBoth)).store
						: (await faulted(db, adapter, newer)).store;
				if (newest === "confirmed") {
					await writeBoth(store);
					await store.writeText(newer, rewrite);
					await store.drain();
				}
				await recoverOrphanedBackups(dir, store);
				await store.drain().catch(() => undefined);
				const row = await db.row(file);
				expect({
					olderKept: (await db.row(older)) !== undefined,
					primary: row === undefined ? "absent" : row.content.includes("the newer backup") ? "newer" : "older",
				}).toEqual(
					newest === "unconfirmed"
						? { olderKept: true, primary: "absent" }
						: { olderKept: true, primary: "newer" },
				);
			}, 60_000);
		}

		describe("listArtifactDirs takes an unconfirmed transcript as a transient fault, never as gone", () => {
			let previous: SessionStorage;
			beforeEach(() => {
				previous = defaultSessionStorage();
			});
			afterEach(() => {
				setDefaultSessionStorage(previous);
			});
			for (const transcriptState of ["unconfirmed", "absent"] as const) {
				it(`an old artifact folder whose transcript is ${transcriptState}: the clear ${transcriptState === "unconfirmed" ? "fails and removes nothing in that pass" : "removes its spill (control)"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const sessionsDir = db.dir.join("sessions-artifacts");
					const folder = path.join(sessionsDir, "-proj-", `2026-12-31T00-00-00-000Z_${sessionId(9)}`);
					const spill = path.join(folder, "1.bash.log");
					await fs.mkdir(folder, { recursive: true });
					await Bun.write(spill, "a spilled tool output");
					const old = new Date(Date.now() - 60 * 24 * 3600 * 1000);
					await fs.utimes(spill, old, old);
					await fs.utimes(folder, old, old);
					const store =
						transcriptState === "unconfirmed"
							? (
									await unconfirmedStore(
										db,
										adapter,
										`${folder}.jsonl`,
										transcript(sessionId(9), "used now", "/a"),
									)
								).store
							: (await faulted(db, adapter, `${folder}.jsonl`)).store;
					setDefaultSessionStorage(store);
					const cleared = await nameOrValue(clearArtifactCache(sessionsDir, 30));
					expect({ cleared, spillKept: await Bun.file(spill).exists() }).toEqual(
						transcriptState === "unconfirmed"
							? { cleared: SessionIndexUnconfirmedError.name, spillKept: true }
							: { cleared: { removed: 1 }, spillKept: false },
					);
				}, 60_000);
			}

			// The spill clear acts on a listing (report-bundle.ts sessionSpillDirs lists the spill root's transcripts to
			// find the session's last use): a listed marked subagent transcript fails the clear, which removes nothing in
			// that pass. A listing names a marked key the index does not hold, so each caller that acts destructively on a
			// listing has a row.
			for (const subagent of ["unconfirmed", "absent"] as const) {
				it(`New key, spill clear: an old session folder whose spill root holds a ${subagent} subagent transcript: the clear ${subagent === "unconfirmed" ? "fails with the typed error and removes nothing in that pass" : "removes its spill (control)"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const sessionsDir = db.dir.join("sessions-spills");
					const folder = path.join(sessionsDir, "-proj-", `2026-12-31T00-00-00-000Z_${sessionId(27)}`);
					const spill = path.join(folder, "1.bash.log");
					const child = path.join(folder, "0-Worker.jsonl");
					await fs.mkdir(folder, { recursive: true });
					await Bun.write(spill, "a spilled tool output");
					const old = new Date(Date.now() - 60 * 24 * 3600 * 1000);
					await fs.utimes(spill, old, old);
					await fs.utimes(folder, old, old);
					// The session's own transcript is absent, so its folder's time is its last use but for the subagent's.
					const store =
						subagent === "unconfirmed"
							? (
									await unconfirmedStore(
										db,
										adapter,
										child,
										transcript(sessionId(28), "a subagent used now", "/s"),
									)
								).store
							: (await faulted(db, adapter, child)).store;
					setDefaultSessionStorage(store);
					const cleared = await nameOrValue(clearArtifactCache(sessionsDir, 30));
					expect({ cleared, spillKept: await Bun.file(spill).exists() }).toEqual(
						subagent === "unconfirmed"
							? { cleared: SessionIndexUnconfirmedError.name, spillKept: true }
							: { cleared: { removed: 1 }, spillKept: false },
					);
				}, 60_000);
			}
		});

		it("hasExactSessionId lets the typed error go up: a journal of the id that is unconfirmed fails the resolve until the settle decides; then the id resumes", async () => {
			await using db = await openLeaseDb(adapter, url!);
			const dir = db.dir.join("sessions", "-resolve-");
			// A journal whose name records no id (a session resumed by path keeps writing it): its header holds the id, so
			// hasExactSessionId reads its size. It is stored and listed; its rewrite, whose answer is lost, makes it
			// unconfirmed.
			const file = path.join(dir, "current.jsonl");
			const writeFirst = async (first: SqlSessionStorage) => {
				await first.writeText(file, transcript(sessionId(10), "the first turn", "/r"));
				await first.drain();
			};
			const { store, settle } = await unconfirmedStore(
				db,
				adapter,
				file,
				transcript(sessionId(10), "held", "/r"),
				writeFirst,
			);
			const resolve = () => resolveExplicitSessionId(sessionId(10), { sessionDir: dir, resume: "local" }, store);
			const whileUndecided = await nameOrValue(resolve());
			await settle();
			const settled = await nameOrValue(resolve());
			expect({ whileUndecided, settled }).toEqual({
				whileUndecided: SessionIndexUnconfirmedError.name,
				settled: "resume",
			});
		}, 60_000);

		describe("Tombstone removal, through existsReconciled", () => {
			beforeEach(() => {
				AgentRegistry.resetGlobalForTests();
				AgentLifecycleManager.resetGlobalForTests();
			});
			afterEach(() => {
				AgentLifecycleManager.resetGlobalForTests();
				AgentRegistry.resetGlobalForTests();
			});
			it("an unconfirmed kill marker that settled present is cleared on reopen", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const sessionFile = db.dir.join("sessions", "-agents-", "Killed-Sub.jsonl");
				const tombstone = getAgentTombstonePath(sessionFile);
				const { store, fault } = await faulted(db, adapter, tombstone);
				await store.writeText(sessionFile, transcript(sessionId(11), "the killed agent's turn", "/k"));
				await store.drain();
				const registry = AgentRegistry.global();
				const lifecycle = AgentLifecycleManager.global();
				const stub = { dispose: async () => {} } as unknown as AgentSession;
				const id = "Killed-Sub";
				const killed = registry.register({
					id,
					displayName: "task",
					kind: "sub",
					parentId: MAIN_AGENT_ID,
					session: stub,
					sessionFile,
					sessionStorage: store,
					status: "running",
				});
				expect(await lifecycle.release(id, killed, { tombstone: true })).toBe(true);
				// The marker is written again with its answer lost and its settle blocked; then it settles `done`: the
				// key stays marked until a read after the settle.
				fault.armed = true;
				fault.blockSettle = true;
				const rewritten = await answerOf(store.writeText(tombstone, ""));
				fault.blockSettle = false;
				await store.settleRequests!([tombstone]);
				const unconfirmed = syncName(() => store.existsSync(tombstone));
				const revived = { dispose: async () => {} } as unknown as AgentSession;
				lifecycle.setPersistedSubagentReviverFactory(
					async () => async () => revived,
					() => 0,
				);
				await lifecycle.ensureLive(id);
				const markerRow = await db.row(tombstone);
				expect({ rewritten: rewritten.answer, unconfirmed, markerGone: markerRow === undefined }).toEqual({
					rewritten: SessionWriteOutcomeUnknownError.name,
					unconfirmed: SessionIndexUnconfirmedError.name,
					markerGone: true,
				});
			}, 60_000);
		});

		describe("New key whose create is unknown: settlement blocked after the create", () => {
			const newKey = (db: LeaseDb, dir: string, name: string): string => db.dir.join("sessions", dir, name);

			it("row 1: listFilesSync lists the key; statSync and existsSync throw the typed error", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const file = newKey(db, "-nk1-", `2026-12-31T00-00-00-000Z_${sessionId(21)}.jsonl`);
				const { store } = await unconfirmedStore(db, adapter, file, transcript(sessionId(21), "the new key", "/n"));
				expect({
					listed: store.listFilesSync(path.dirname(file), "*.jsonl"),
					nested: store.listFilesSync(db.dir.join("sessions"), "*/*.jsonl"),
					otherPattern: store.listFilesSync(path.dirname(file), "*.bak"),
					stat: syncName(() => store.statSync(file).size),
					exists: syncName(() => store.existsSync(file)),
					stored: (await db.row(file)) !== undefined,
				}).toEqual({
					listed: [file],
					nested: [file],
					otherPattern: [],
					stat: SessionIndexUnconfirmedError.name,
					exists: SessionIndexUnconfirmedError.name,
					stored: true,
				});
			}, 60_000);

			for (const name of ["current.jsonl", "named"] as const) {
				it(`row 2: resolveExplicitSessionId never answers "create" for an id a new unconfirmed journal holds (${name === "named" ? "a journal named for the id" : "a journal whose name records no id: rejects with the typed error"})`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const dir = db.dir.join("sessions", "-nk2-");
					const file = path.join(dir, name === "named" ? `2026-12-31T00-00-00-000Z_${sessionId(22)}.jsonl` : name);
					const { store, settle } = await unconfirmedStore(
						db,
						adapter,
						file,
						transcript(sessionId(22), "held", "/r"),
					);
					const resolve = () =>
						resolveExplicitSessionId(sessionId(22), { sessionDir: dir, resume: "local" }, store);
					const whileUndecided = await nameOrValue(resolve());
					await settle();
					const settled = await nameOrValue(resolve());
					expect(whileUndecided).not.toBe("create");
					if (name === "current.jsonl") expect(whileUndecided).toBe(SessionIndexUnconfirmedError.name);
					expect(settled).toBe("resume");
				}, 60_000);
			}

			/**
			 * A journal named for the id, whose create is unknown: the resolve keeps "resume" for it; the open settles
			 * first (`statReconciled`). `done`: it reads the stored journal. `void`: it finds no journal and takes the
			 * path an open of a missing file takes today, `SessionManager.open` without `throwIfMissing`
			 * (session-manager.ts `open`, as main.ts `openResumeTarget` opens a resume target): a new session, with a new
			 * id, at that path. Neither arm leaves a second journal for the id or reads the turn the store does not hold.
			 */
			for (const arm of ["done", "void"] as const) {
				it(`Resume with an unknown create (${arm}): the resolve answers resume for a journal named for the id; the open settles first and ${arm === "done" ? "reads the stored journal" : "finds no journal: a new session at the path, no second journal for the id, no stale read"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const id = sessionId(29);
					const dir = db.dir.join("sessions", "-case-a-");
					const file = path.join(dir, `2026-12-31T00-00-00-000Z_${id}.jsonl`);
					const { store, fault } = await unconfirmedStore(
						db,
						adapter,
						file,
						transcript(id, "the held turn", "/a"),
						undefined,
						arm === "void",
					);
					const [requestId] = requestIds(fault);
					const resolved = await nameOrValue(
						resolveExplicitSessionId(id, { sessionDir: dir, resume: "local" }, store),
					);
					fault.blockSettle = false;
					const opened = await SessionManager.open(file, dir, store, OPTIONS);
					const receipt = requestId === undefined ? "no id" : (await receipts(db)).get(requestId);
					const openedId = opened.getSessionId();
					const held = JSON.stringify(opened.getEntries()).includes("the held turn");
					await opened.close().catch(() => undefined);
					// Every stored journal whose header names the id.
					const holding: string[] = [];
					for (const row of await db.sql(`SELECT path FROM ${db.table}`)) {
						const stored = await db.row(String(row.path));
						if (stored?.content.includes(`"id":"${id}"`)) holding.push(String(row.path));
					}
					expect({
						resolved,
						// The settle's statement (its `void` insert, which a `done` receipt leaves as it is) ran during the open.
						settles: fault.settles,
						receipt: receipt ?? "deleted",
						openedId: openedId === id ? "the id" : "a new id",
						held,
						holding,
					}).toEqual({
						resolved: "resume",
						settles: 1,
						// SQLite deletes a released receipt at the next write (there the attempt's call returned, which
						// proves it finished): the open writes the new session.
						receipt: arm === "void" && adapter === "sqlite" ? "deleted" : arm,
						openedId: arm === "done" ? "the id" : "a new id",
						held: arm === "done",
						holding: arm === "done" ? [file] : [],
					});
				}, 60_000);
			}

			/**
			 * The id table names a journal for the id that the store holds as unconfirmed, outside the listing of
			 * `sessionDir` (in another project directory, or in a directory below `sessionDir`):
			 * `resolveExplicitSessionId` checks `isUnconfirmed` on the rows before `sessionHoldingId` and rejects with the
			 * typed error, never "create". Once the settle decides, the resolve answers as for a stored journal: another
			 * project's id is in use for a local resume; one below `sessionDir` resumes.
			 */
			describe("A journal the id table names outside sessionDir", () => {
				let settingsState: SettingsTestState | undefined;
				beforeEach(() => {
					settingsState = beginSettingsTest();
				});
				afterEach(() => {
					restoreSettingsTestState(settingsState);
					settingsState = undefined;
				});
				for (const arm of ["other directory", "subdirectory"] as const) {
					it(`Id table (${arm} arm): a journal the id table names for the id, whose create is unknown: the resolve rejects with the typed error, never "create"; once the settle decides, it answers`, async () => {
						await using db = await openLeaseDb(adapter, url!);
						setAgentDir(db.dir.join("agent"));
						const root = getSessionsDir();
						const own = path.join(root, "-own-");
						const id = sessionId(30);
						const name = `2026-12-31T00-00-00-000Z_${id}.jsonl`;
						const file =
							arm === "other directory"
								? path.join(root, "-other-", name)
								: path.join(own, `2026-12-31T00-00-00-000Z_${sessionId(31)}`, name);
						const { store, settle } = await unconfirmedStore(db, adapter, file, transcript(id, "held", "/b"));
						const resolve = () => resolveExplicitSessionId(id, { sessionDir: own, resume: "local" }, store);
						const whileUndecided = await nameOrValue(resolve());
						await settle();
						const settled = await nameOrValue(resolve());
						expect({ whileUndecided, settled }).toEqual({
							whileUndecided: SessionIndexUnconfirmedError.name,
							settled: arm === "other directory" ? SessionIdError.name : "resume",
						});
					}, 60_000);
				}
			});

			/**
			 * `listDirsSync` names a directory that holds a marked key the index does not hold, so `listTranscriptTree`
			 * lists a nested marked key.
			 */
			it("listTranscriptTree lists a nested marked key the index does not hold", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const root = db.dir.join("sessions", "-tree-");
				const confirmed = path.join(root, `2026-12-31T00-00-00-000Z_${sessionId(32)}.jsonl`);
				const nested = path.join(root, "a", "b", "0-Worker.jsonl");
				const writeConfirmed = async (first: SqlSessionStorage) => {
					await first.writeText(confirmed, transcript(sessionId(32), "a stored session", "/t"));
					await first.drain();
				};
				const { store } = await unconfirmedStore(
					db,
					adapter,
					nested,
					transcript(sessionId(33), "a nested subagent", "/t"),
					writeConfirmed,
				);
				expect({
					dirs: store.listDirsSync(root),
					tree: listTranscriptTree(store, root).sort(),
					stat: syncName(() => store.statSync(nested).size),
				}).toEqual({
					dirs: ["a"],
					tree: [confirmed, nested].sort(),
					stat: SessionIndexUnconfirmedError.name,
				});
			}, 60_000);

			/**
			 * `holdTemporaryArtifacts` removes a temporary lease whose tree holds a nested marked key the index does not
			 * hold (one `listDirsSync` names, as in the row above); its unlink is a new request that settles the ambiguous
			 * create first. `done`: the removal settles and removes the key. `void`: the unlink's ENOENT counts as gone,
			 * and the removal completes. Settlement blocked: the unlink fails `not sent`, with the create's unknown
			 * outcome as its cause (a write whose settle of an earlier ambiguous request cannot decide is not sent), the
			 * removal rejects with that error, the key stays, and the directory is neither removed nor let go of.
			 */
			for (const arm of ["done", "void", "blocked"] as const) {
				it(`Temporary lease removal (${arm}): holdTemporaryArtifacts removes a lease whose nested transcript's create is unknown: ${arm === "blocked" ? "the removal rejects with the unlink's error, the key and the directory stay" : "the removal settles it and completes"}`, async () => {
					await using db = await openLeaseDb(adapter, url!);
					const artifactsDir = db.dir.join(`lease-${arm}`);
					await fs.mkdir(artifactsDir, { recursive: true });
					const key = path.join(artifactsDir, "nested", "0-Worker.jsonl");
					const { store, fault } = await unconfirmedStore(
						db,
						adapter,
						key,
						transcript(sessionId(34), "a temporary subagent", "/d"),
						undefined,
						arm === "void",
					);
					if (arm !== "blocked") fault.blockSettle = false;
					let letGo = 0;
					const holds = holdTemporaryArtifacts({
						sessionFile: null,
						artifactsDir,
						storage: store,
						temporary: true,
						unregister: () => {
							letGo++;
						},
					});
					const firstRelease = holds.releaseResult();
					const removal = await holds.releaseAgent().then(
						() => "removed",
						(error: unknown) =>
							error instanceof Error
								? `${error.name}${error.cause instanceof Error ? ` (cause ${error.cause.name})` : ""}`
								: String(error),
					);
					await firstRelease.catch(() => undefined);
					expect({
						removal,
						stored: (await db.row(key)) !== undefined,
						directory: await fs.stat(artifactsDir).then(
							() => "kept",
							() => "removed",
						),
						letGo,
					}).toEqual(
						arm === "blocked"
							? {
									removal: `${SessionWriteNotSentError.name} (cause ${SessionWriteOutcomeUnknownError.name})`,
									stored: true,
									directory: "kept",
									letGo: 0,
								}
							: { removal: "removed", stored: false, directory: "removed", letGo: 1 },
					);
				}, 60_000);
			}

			it("row 3: a refreshing load reads the stored row by key", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const file = newKey(db, "-nk3-", `2026-12-31T00-00-00-000Z_${sessionId(23)}.jsonl`);
				const text = transcript(sessionId(23), "the stored turn", "/v");
				const { store } = await unconfirmedStore(db, adapter, file, text);
				const loaded = await loadSessionFile(file, store, { refresh: true });
				expect({
					sourceSize: loaded.sourceSize,
					stored: JSON.stringify(loaded.entries).includes("the stored turn"),
				}).toEqual({ sourceSize: Buffer.byteLength(text), stored: true });
			}, 60_000);

			it("row 4: a directly written unconfirmed backup: its primary gets no promotion in that pass", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const dir = db.dir.join("sessions", "-nk4-");
				const file = path.join(dir, `2026-12-31T00-00-00-000Z_${sessionId(24)}.jsonl`);
				const older = `${file}.1700000000000.bak`;
				const newer = `${file}.1700000000001.bak`;
				const writeOlder = async (store: SqlSessionStorage) => {
					await store.writeText(older, transcript(sessionId(24), "the older backup", "/b"));
					await store.drain();
				};
				const { store } = await unconfirmedStore(
					db,
					adapter,
					newer,
					transcript(sessionId(24), "the newer backup", "/b"),
					writeOlder,
				);
				const listed = store.listFilesSync(dir, "*.bak").sort();
				await recoverOrphanedBackups(dir, store);
				await store.drain().catch(() => undefined);
				expect({
					listed,
					olderKept: (await db.row(older)) !== undefined,
					newerKept: (await db.row(newer)) !== undefined,
					primary: (await db.row(file)) === undefined ? "absent" : "promoted",
				}).toEqual({ listed: [older, newer].sort(), olderKept: true, newerKept: true, primary: "absent" });
			}, 60_000);

			it("row 5: after the settle decides done, the key is confirmed present (a read started after the settle)", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const file = newKey(db, "-nk5-", `2026-12-31T00-00-00-000Z_${sessionId(25)}.jsonl`);
				const text = transcript(sessionId(25), "the committed create", "/d");
				const { store, fault, settle } = await unconfirmedStore(db, adapter, file, text);
				const [id] = requestIds(fault);
				await settle();
				await store.reconcile!([file]);
				expect({
					receipt: id === undefined ? "no id" : (await receipts(db)).get(id),
					exists: syncName(() => store.existsSync(file)),
					size: syncName(() => store.statSync(file).size),
					listed: store.listFilesSync(path.dirname(file), "*.jsonl"),
				}).toEqual({
					receipt: "done",
					exists: "true",
					size: String(Buffer.byteLength(text)),
					listed: [file],
				});
			}, 60_000);

			it("row 6: after void, the key is confirmed absent and no longer listed (a read started after the settle)", async () => {
				await using db = await openLeaseDb(adapter, url!);
				const file = newKey(db, "-nk6-", `2026-12-31T00-00-00-000Z_${sessionId(26)}.jsonl`);
				const { store, fault, settle } = await unconfirmedStore(
					db,
					adapter,
					file,
					transcript(sessionId(26), "the rolled-back create", "/v"),
					undefined,
					true,
				);
				const [id] = requestIds(fault);
				const listedWhileUnknown = store.listFilesSync(path.dirname(file), "*.jsonl");
				await settle();
				await store.reconcile!([file]);
				expect({
					listedWhileUnknown,
					receipt: id === undefined ? "no id" : (await receipts(db)).get(id),
					stored: (await db.row(file)) !== undefined,
					exists: syncName(() => store.existsSync(file)),
					listed: store.listFilesSync(path.dirname(file), "*.jsonl"),
				}).toEqual({
					listedWhileUnknown: [file],
					receipt: "void",
					stored: false,
					exists: "false",
					listed: [],
				});
			}, 60_000);
		});
	});
}

/** What `promise` resolved with, or its error's name. */
function nameOrValue<T>(promise: Promise<T>): Promise<T | string> {
	return promise.catch((error: unknown) => (error instanceof Error ? error.name : String(error)));
}
