/**
 * A project move of a session under `session.storage: sql` checks the session's journal where the store keeps it, not
 * in a file on disk, which such a session does not have. The freeze's check proves the row the session left: its own
 * header at the revision the session's pin of the path names, with the bytes and the title the pin knows, or, for a
 * draft, no row at its path. From then until the session's first whole write after the move lands, that proof is all
 * the session expects of its journal. The moved phase and the thaw pass for the proven revision, or where one whole
 * read finds exactly the proven bytes and title, at the session's path or at the new path the move gives it; anything
 * else is refused, and the writers stay parked. The adoption pins the proof, so the first write after the thaw is
 * compared with it, by its tag, under the row lock. A refused write goes again in place only where the row is proven
 * to be the proof again; otherwise the session goes on in a sibling, and no other writer's bytes are read into it or
 * written over. Some cases move the session's row to its new path, as a coordinator that moves a SQL session's row
 * with its project would, so the session holds no pin of the new path before the adoption. Runs against SQLite
 * always, and against PostgreSQL and MySQL or MariaDB when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name
 * a throwaway database. Every test uses its own tables.
 *
 * The move control is one per process: a case still running when its time runs out goes on into the next case, whose
 * freeze waits behind it, so each case and its cleanup get a minute, well past the slowest run seen.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { NO_JOURNAL_TAG } from "@oh-my-pi/pi-coding-agent/session/journal-revision";
import { applyMoveControl } from "@oh-my-pi/pi-coding-agent/session/live-project-move";
import { remapMovePath } from "@oh-my-pi/pi-coding-agent/session/move-control";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage, SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { droppingTag, type TagDrop } from "./sql-chain9-fixture";
import {
	appendAsOlderBuild,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

const CASE_MS = 60_000;
setDefaultTimeout(CASE_MS);

let cleanup: AsyncDisposableStack;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
});

afterEach(
	async () => {
		vi.restoreAllMocks();
		await cleanup.disposeAsync();
	},
	{ timeout: CASE_MS },
);

/** As an older build, which claims nothing, does: store `text` as the whole transcript at `file`. */
async function storeAsOlderBuild(db: LeaseDb, file: string, text: string): Promise<void> {
	const older = await db.open({ claims: false });
	await older.writeText(file, text);
	await older.drain();
}

/** As an older build does: move the row at `file` to `next`, bytes and all. */
async function renameAsOlderBuild(db: LeaseDb, file: string, next: string): Promise<void> {
	const older = await db.open({ claims: false });
	await older.rename(file, next);
	await older.drain();
}

/** As an older build does: remove the row at `file`. */
async function removeAsOlderBuild(db: LeaseDb, file: string): Promise<void> {
	const older = await db.open({ claims: false });
	await older.unlink(file);
	await older.drain();
}

/** A transcript of another session in `cwd`, exactly `bytes` bytes long. */
function transcriptOfLength(bytes: number, cwd: string): string {
	const id = Bun.randomUUIDv7();
	const pad = bytes - Buffer.byteLength(transcript(id, "", cwd));
	const text = transcript(id, "x".repeat(Math.max(0, pad)), cwd);
	if (Buffer.byteLength(text) !== bytes) throw new Error(`no transcript of ${bytes} bytes`);
	return text;
}

interface MovingOptions {
	/** The session's path lies under the moved project, so the move gives it a new path. */
	keyMoves?: boolean;
	/** The session writes nothing before the move: a draft, with no row. */
	draft?: boolean;
	/** Directories the session's header names, set before its first write. */
	additionalDirectories?: (from: string) => string[];
	/** What the session's store sends its statements through. */
	wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient;
}

/**
 * A database of `backend`'s server, a session of one of its stores, in the first of two project directories, with one
 * stored exchange (none for a draft), the move of the first directory onto the second, the session's stored bytes,
 * another session's transcript, and a move token. When the test ends the move thaws, the session closes, and then the
 * database goes. `checked(text)` names the bytes the move checks, where a case stores other bytes of its own before
 * the freeze.
 */
async function movingSession(backend: (typeof LEASE_BACKENDS)[number], options: MovingOptions = {}) {
	const { adapter, url } = backend;
	const db = await openLeaseDb(adapter, url ?? "");
	cleanup.defer(() => db[Symbol.asyncDispose]());
	useAgentDir(cleanup, db.dir.join("agent"));
	const store = await db.open({ lease: STILL, wrap: options.wrap });
	const from = db.dir.join("project-a");
	const to = db.dir.join("project-b");
	fs.mkdirSync(from, { recursive: true });
	fs.mkdirSync(to, { recursive: true });
	const sessionDir = options.keyMoves ? path.join(from, "sessions") : db.dir.join("sessions");
	const manager = SessionManager.create(from, sessionDir, store, { suppressBreadcrumb: true });
	cleanup.defer(() => manager.close().catch(() => {}));
	if (options.additionalDirectories) await manager.setAdditionalDirectories(options.additionalDirectories(from));
	if (!options.draft) {
		manager.appendMessage(userTurn("before the move"));
		manager.appendMessage(assistant("a reply"));
		await manager.flush();
	}
	const file = manager.getSessionFile();
	if (!file) throw new Error("the session has no path");
	const own = options.draft ? undefined : (await db.row(file))?.content;
	if (!options.draft && !own) throw new Error("the session has no row");
	let proven = own;
	const paths = [{ from, to }];
	const token = crypto.randomUUID();
	cleanup.defer(async () => {
		// A case that stopped part way can leave this runtime frozen, and no later case could freeze it. The bytes the
		// move checked go back where its checks read them (a draft's path is emptied), the session's store reads its
		// index again, and the moved phase and the thaw run again: they pass for exactly those bytes. A build whose
		// thaw compares only its pin of the path passes once the case pins the row there for the session. A build
		// whose checks refuse even that would leave every later case frozen out: last, the session's checks pass
		// unread, so the runtime thaws and only this case fails.
		const at = () => remapMovePath(manager.getSessionFile() ?? file, paths);
		const finish = async () => {
			await store.refresh();
			await applyMoveControl({ phase: "moved", token, paths });
			await applyMoveControl({ phase: "thaw", token });
		};
		await applyMoveControl({ phase: "thaw", token })
			.catch(async () => {
				if (proven === undefined) await removeAsOlderBuild(db, at());
				else await storeAsOlderBuild(db, at(), proven);
				await finish();
			})
			.catch(async () => {
				const revision = await store.readStoredRevision?.(at());
				if (revision && revision !== "absent") {
					store.pinRevision?.(at(), { size: revision.size, tag: revision.tag }, manager);
				}
				await finish();
			})
			.catch(async () => {
				vi.spyOn(manager, "verifyProjectJournal").mockResolvedValue(undefined);
				await applyMoveControl({ phase: "thaw", token }).catch(finish);
			})
			.catch(() => {});
	});
	const other = transcript(Bun.randomUUIDv7(), "a turn of another session", to);
	const movedFile = remapMovePath(file, paths);
	const checked = (text: string) => {
		proven = text;
	};
	return { db, store, manager, id: manager.getSessionId(), file, movedFile, own, other, to, paths, token, checked };
}

/**
 * `store`, whose next read of a stored header after `arm()` runs `act` once the read is back, before its caller sees
 * it; `acted()` counts those runs. This build reads a header with a stored chunked read; an older one read it with
 * `readStoredSlices` or `readStoredHeads`, which count too.
 */
function actAfterNextHeaderRead(store: SqlSessionStorage, act: () => Promise<void>) {
	let armed = false;
	let acted = 0;
	const after = async <T>(read: Promise<T>): Promise<T> => {
		const result = await read;
		if (armed) {
			armed = false;
			await act();
			acted++;
		}
		return result;
	};
	const spied = store as unknown as Record<string, (...args: unknown[]) => unknown>;
	for (const name of ["readStoredSlices", "readStoredHeads"]) {
		const read = spied[name]?.bind(store);
		if (read) vi.spyOn(spied, name).mockImplementation((...args) => after(read(...args) as Promise<unknown>));
	}
	const readChunks = spied.readChunks?.bind(store);
	if (readChunks) {
		vi.spyOn(spied, "readChunks").mockImplementation((...args) => {
			const items = readChunks(...args) as AsyncIterable<unknown>;
			if (args[2] !== "stored") return items;
			return (async function* () {
				const read = (async () => {
					const all: unknown[] = [];
					for await (const item of items) all.push(item);
					return all;
				})();
				yield* await after(read);
			})();
		});
	}
	return {
		arm: () => {
			armed = true;
		},
		acted: () => acted,
	};
}

/** The stored content at `file`, its header, and which of the turns this file's cases write it holds. */
async function storedAt(db: LeaseDb, file: string) {
	const content = (await db.row(file))?.content ?? "";
	const header = sessionHeaderFromPrefix(Buffer.from(content))?.header;
	return {
		id: header?.id,
		parent: header?.parentSession,
		cwd: header?.cwd,
		turns: ["before the move", "another writer's turn", "after the move"].filter(turn => content.includes(turn)),
	};
}

for (const backend of LEASE_BACKENDS) {
	describe.skipIf(!backend.url)(`a project move of a SQL-stored session (${backend.adapter})`, () => {
		it("reads the header the store holds: its own moves, another session's is refused", async () => {
			const { db, manager, id, file, own, other, to, paths, token } = await movingSession(backend);

			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			await storeAsOlderBuild(db, file, other);
			await expect(applyMoveControl({ phase: "moved", token, paths })).rejects.toThrow(
				`Cannot identify session ${id} at ${file}`,
			);
			await expect(applyMoveControl({ phase: "thaw", token })).rejects.toThrow("not adopted");
			expect((await db.row(file))?.content).toBe(other);

			await storeAsOlderBuild(db, file, own ?? "");
			await applyMoveControl({ phase: "moved", token, paths });
			expect(manager.getRecordedCwd()).toBe(to);
			await applyMoveControl({ phase: "thaw", token });
			manager.appendMessage(userTurn("after the move"));
			await manager.flush();
			expect({ file: manager.getSessionFile(), ...(await storedAt(db, file)) }).toEqual({
				file,
				id,
				parent: undefined,
				cwd: to,
				turns: ["before the move", "after the move"],
			});
		});

		it("stays frozen over a transcript another writer stores after the adoption's read of the header", async () => {
			const { db, store, manager, id, file, own, other, to, paths, token } = await movingSession(backend);
			const replacing = actAfterNextHeaderRead(store, () => storeAsOlderBuild(db, file, other));

			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			replacing.arm();
			await applyMoveControl({ phase: "moved", token, paths });
			expect({ stored: replacing.acted(), cwd: manager.getRecordedCwd() }).toEqual({ stored: 1, cwd: to });
			await expect(applyMoveControl({ phase: "thaw", token })).rejects.toThrow(
				`Cannot identify session ${id} at ${file}`,
			);
			expect(() => manager.appendMessage(userTurn("while another transcript is there"))).toThrow("frozen");
			expect((await db.row(file))?.content).toBe(other);

			await storeAsOlderBuild(db, file, own ?? "");
			await applyMoveControl({ phase: "thaw", token });
			manager.appendMessage(userTurn("after the move"));
			await manager.flush();
			expect({ file: manager.getSessionFile(), ...(await storedAt(db, file)) }).toEqual({
				file,
				id,
				parent: undefined,
				cwd: to,
				turns: ["before the move", "after the move"],
			});
		});

		it("goes on in a sibling over a transcript another writer stores after the thaw's read of the header", async () => {
			const { db, store, manager, id, file, other, to, paths, token } = await movingSession(backend);
			const replacing = actAfterNextHeaderRead(store, () => storeAsOlderBuild(db, file, other));

			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			await applyMoveControl({ phase: "moved", token, paths });
			replacing.arm();
			await applyMoveControl({ phase: "thaw", token });
			expect(replacing.acted()).toBe(1);
			manager.appendMessage(userTurn("after the move"));
			await manager.flush();

			expect((await db.row(file))?.content).toBe(other);
			const sibling = manager.getSessionFile() ?? "";
			expect({ moved: sibling !== file, ...(await storedAt(db, sibling)) }).toEqual({
				moved: true,
				id: manager.getSessionId(),
				parent: id,
				cwd: to,
				turns: ["before the move", "after the move"],
			});
		});

		for (const keyMoves of [false, true]) {
			const where = keyMoves ? "at the path the move gives it" : "at its path";
			it(`keeps another session's transcript of the same length, stored ${where} after the thaw's read`, async () => {
				const { db, store, manager, id, file, movedFile, own, to, paths, token } = await movingSession(backend, {
					keyMoves,
				});
				const at = keyMoves ? movedFile : file;
				const rival = transcriptOfLength(Buffer.byteLength(own ?? ""), to);
				const replacing = actAfterNextHeaderRead(store, () => storeAsOlderBuild(db, at, rival));

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				if (keyMoves) await renameAsOlderBuild(db, file, movedFile);
				await applyMoveControl({ phase: "moved", token, paths });
				replacing.arm();
				await applyMoveControl({ phase: "thaw", token });
				expect(replacing.acted()).toBe(1);
				manager.appendMessage(userTurn("after the move"));
				await manager.flush();

				expect((await db.row(at))?.content).toBe(rival);
				const sibling = manager.getSessionFile() ?? "";
				expect({ moved: sibling !== at, ...(await storedAt(db, sibling)) }).toEqual({
					moved: true,
					id: manager.getSessionId(),
					parent: id,
					cwd: to,
					turns: ["before the move", "after the move"],
				});
			});

			it(`stays frozen over a turn another writer appends ${where} after the moved phase's read`, async () => {
				const { db, store, manager, id, file, movedFile, paths, token } = await movingSession(backend, {
					keyMoves,
				});
				const at = keyMoves ? movedFile : file;
				const appending = actAfterNextHeaderRead(store, async () => {
					await appendAsOlderBuild(db, at, "appended", "another writer's turn");
					// The session's store reads the grown row, as a refresh between the read and the adoption would.
					await store.refresh();
				});

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				if (keyMoves) await renameAsOlderBuild(db, file, movedFile);
				appending.arm();
				await applyMoveControl({ phase: "moved", token, paths });
				expect({ appended: appending.acted(), file: manager.getSessionFile() }).toEqual({ appended: 1, file: at });
				await expect(applyMoveControl({ phase: "thaw", token })).rejects.toThrow(
					`Cannot move session ${id}: another writer changed ${at}`,
				);
				expect(() => manager.appendMessage(userTurn("after the move"))).toThrow("frozen");
				expect((await storedAt(db, at)).turns).toEqual(["before the move", "another writer's turn"]);
			});
		}

		it("refuses a change of the same session's bytes stored after the freeze's read, until its own are back", async () => {
			const { db, manager, id, file, own, to, paths, token } = await movingSession(backend);
			const edited = (own ?? "").replace("a reply", "b reply");
			expect(Buffer.byteLength(edited)).toBe(Buffer.byteLength(own ?? ""));

			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			await storeAsOlderBuild(db, file, edited);
			await expect(applyMoveControl({ phase: "moved", token, paths })).rejects.toThrow(
				`Cannot move session ${id}: another writer changed ${file}`,
			);
			expect((await db.row(file))?.content).toBe(edited);

			await storeAsOlderBuild(db, file, own ?? "");
			await applyMoveControl({ phase: "moved", token, paths });
			await applyMoveControl({ phase: "thaw", token });
			manager.appendMessage(userTurn("after the move"));
			await manager.flush();
			expect({ file: manager.getSessionFile(), ...(await storedAt(db, file)) }).toEqual({
				file,
				id,
				parent: undefined,
				cwd: to,
				turns: ["before the move", "after the move"],
			});
		});

		it("refuses a draft's move while another store holds a transcript at the draft's path", async () => {
			const { db, manager, id, file, other, to, paths, token } = await movingSession(backend, { draft: true });

			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			await storeAsOlderBuild(db, file, other);
			await expect(applyMoveControl({ phase: "moved", token, paths })).rejects.toThrow(
				`Cannot move session ${id}: it stored nothing, but ${file} holds a transcript`,
			);
			expect((await db.row(file))?.content).toBe(other);

			await removeAsOlderBuild(db, file);
			await applyMoveControl({ phase: "moved", token, paths });
			await applyMoveControl({ phase: "thaw", token });
			manager.appendMessage(userTurn("after the move"));
			manager.appendMessage(assistant("a reply"));
			await manager.flush();
			expect({ file: manager.getSessionFile(), ...(await storedAt(db, file)) }).toEqual({
				file,
				id,
				parent: undefined,
				cwd: to,
				turns: ["after the move"],
			});
		});

		it("moves a session whose stored header is longer than 64 KiB", async () => {
			const directories = (from: string) =>
				Array.from({ length: 200 }, (_, i) => path.join(from, `${"d".repeat(400)}-${i}`));
			const { db, manager, id, file, own, to, paths, token } = await movingSession(backend, {
				additionalDirectories: directories,
			});
			const header = sessionHeaderFromPrefix(Buffer.from(own ?? ""));
			expect(header?.end).toBeGreaterThan(64 * 1024);

			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			await applyMoveControl({ phase: "moved", token, paths });
			await applyMoveControl({ phase: "thaw", token });
			manager.appendMessage(userTurn("after the move"));
			await manager.flush();
			const stored = sessionHeaderFromPrefix(Buffer.from((await db.row(file))?.content ?? ""))?.header;
			expect({
				file: manager.getSessionFile(),
				...(await storedAt(db, file)),
				directories: stored?.additionalDirectories,
			}).toEqual({
				file,
				id,
				parent: undefined,
				cwd: to,
				turns: ["before the move", "after the move"],
				directories: directories(to),
			});
		});
	});
}

for (const backend of LEASE_BACKENDS) {
	describe.skipIf(!backend.url)(
		`a project move holds a SQL-stored session to the row it checked (${backend.adapter})`,
		() => {
			for (const keyMoves of [false, true]) {
				const where = keyMoves ? "at the path the move gives it" : "at its path";
				it(`goes on in a sibling over a turn another writer appends ${where} after the thaw's read`, async () => {
					const { db, store, manager, id, file, movedFile, to, paths, token } = await movingSession(backend, {
						keyMoves,
					});
					const at = keyMoves ? movedFile : file;
					let peer: string | undefined;
					const appending = actAfterNextHeaderRead(store, async () => {
						await appendAsOlderBuild(db, at, "appended", "another writer's turn");
						peer = (await db.row(at))?.content;
					});

					await applyMoveControl({ phase: "freeze", token, ids: [id] });
					if (keyMoves) await renameAsOlderBuild(db, file, movedFile);
					await applyMoveControl({ phase: "moved", token, paths });
					appending.arm();
					await applyMoveControl({ phase: "thaw", token });
					manager.appendMessage(userTurn("after the move"));
					await manager.flush();

					const sibling = manager.getSessionFile() ?? "";
					expect({
						appended: appending.acted(),
						peerKept: peer !== undefined && (await db.row(at))?.content === peer,
						moved: sibling !== at,
						...(await storedAt(db, sibling)),
					}).toEqual({
						appended: 1,
						peerKept: true,
						moved: true,
						id: manager.getSessionId(),
						parent: id,
						cwd: to,
						turns: ["before the move", "after the move"],
					});
				});
			}

			it("goes on in a sibling over a transcript of its own id another writer stores at a draft's path after the thaw", async () => {
				const { db, manager, id, file, to, paths, token } = await movingSession(backend, { draft: true });

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await applyMoveControl({ phase: "moved", token, paths });
				await applyMoveControl({ phase: "thaw", token });
				const peer = transcript(id, "another writer's turn", to);
				await storeAsOlderBuild(db, file, peer);
				manager.appendMessage(userTurn("after the move"));
				manager.appendMessage(assistant("a reply"));
				await manager.flush();

				const sibling = manager.getSessionFile() ?? "";
				expect({
					peer: (await db.row(file))?.content,
					moved: sibling !== file,
					...(await storedAt(db, sibling)),
				}).toEqual({
					peer,
					moved: true,
					id: manager.getSessionId(),
					parent: id,
					cwd: to,
					turns: ["after the move"],
				});
			});

			it("keeps a longer edit another writer makes to one of its entries after the thaw's read", async () => {
				const { db, store, manager, id, file, to, paths, token } = await movingSession(backend);
				let edited: string | undefined;
				const editing = actAfterNextHeaderRead(store, async () => {
					edited = (await db.row(file))?.content.replace("a reply", "a longer reply another writer stored");
					await storeAsOlderBuild(db, file, edited ?? "");
				});

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await applyMoveControl({ phase: "moved", token, paths });
				editing.arm();
				await applyMoveControl({ phase: "thaw", token });
				manager.appendMessage(userTurn("after the move"));
				await manager.flush();

				const sibling = manager.getSessionFile() ?? "";
				expect({
					editKept: edited !== undefined && (await db.row(file))?.content === edited,
					moved: sibling !== file,
					...(await storedAt(db, sibling)),
				}).toEqual({
					editKept: true,
					moved: true,
					id: manager.getSessionId(),
					parent: id,
					cwd: to,
					turns: ["before the move", "after the move"],
				});
			});

			it("goes on in place over its own bytes stored again at the path the move gives it after the thaw's read", async () => {
				const { db, store, manager, id, file, movedFile, own, to, paths, token } = await movingSession(backend, {
					keyMoves: true,
				});
				const restoring = actAfterNextHeaderRead(store, () => storeAsOlderBuild(db, movedFile, own ?? ""));

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await renameAsOlderBuild(db, file, movedFile);
				await applyMoveControl({ phase: "moved", token, paths });
				restoring.arm();
				await applyMoveControl({ phase: "thaw", token });
				manager.appendMessage(userTurn("after the move"));
				await manager.flush();

				expect({
					stored: restoring.acted(),
					file: manager.getSessionFile(),
					...(await storedAt(db, movedFile)),
				}).toEqual({
					stored: 1,
					file: movedFile,
					id,
					parent: undefined,
					cwd: to,
					turns: ["before the move", "after the move"],
				});
			});

			// A PostgreSQL append statement whose answer names no revision leaves a pin that names none: the case makes one
			// by dropping the column the answer carries the revision in.
			it.skipIf(backend.adapter !== "postgres")(
				"refuses the moved phase over an equal-length edit another writer stores after the freeze, where the last append named no revision",
				async () => {
					const drop: TagDrop = { on: false, refused: 0 };
					const { db, store, manager, id, file, to, paths, token, checked } = await movingSession(backend, {
						wrap: client => droppingTag(client, drop),
					});
					drop.on = true;
					manager.appendMessage(userTurn("a turn stored without a revision"));
					await manager.flush();
					drop.on = false;
					const own = (await db.row(file))?.content ?? "";
					checked(own);
					expect(store.pinnedRevision?.(file, manager)?.tag).toBe(NO_JOURNAL_TAG);
					const edited = own.replace("a turn stored without a revision", "A TURN STORED WITHOUT A REVISION");

					await applyMoveControl({ phase: "freeze", token, ids: [id] });
					await storeAsOlderBuild(db, file, edited);
					await expect(applyMoveControl({ phase: "moved", token, paths })).rejects.toThrow(
						`Cannot move session ${id}: another writer changed ${file}`,
					);
					expect((await db.row(file))?.content).toBe(edited);

					await storeAsOlderBuild(db, file, own);
					await applyMoveControl({ phase: "moved", token, paths });
					await applyMoveControl({ phase: "thaw", token });
					manager.appendMessage(userTurn("after the move"));
					await manager.flush();
					const stored = (await db.row(file))?.content ?? "";
					expect({
						file: manager.getSessionFile(),
						withoutRevision: stored.includes("a turn stored without a revision"),
						...(await storedAt(db, file)),
					}).toEqual({
						file,
						withoutRevision: true,
						id,
						parent: undefined,
						cwd: to,
						turns: ["before the move", "after the move"],
					});
				},
			);

			// A slot with no pin, as the store leaves it where nothing of this session set one; the case empties it.
			it("refuses to freeze a written session while nothing it wrote or read names the row at its path", async () => {
				const { db, store, manager, id, file, own, token } = await movingSession(backend);
				store.unpinRevision?.(file, manager);
				const edited = (own ?? "").replace("a reply", "b reply");
				await storeAsOlderBuild(db, file, edited);

				await expect(applyMoveControl({ phase: "freeze", token, ids: [id] })).rejects.toThrow(
					`Cannot move session ${id}: nothing it wrote or read proves what ${file} holds`,
				);
				expect((await db.row(file))?.content).toBe(edited);
			});

			for (const when of ["before the rename", "at the path the move gives it, just after the rename"] as const) {
				it(`refuses the moved phase over a turn another writer appends ${when}, until its own bytes are back`, async () => {
					const { db, manager, id, file, movedFile, own, to, paths, token } = await movingSession(backend, {
						keyMoves: true,
					});

					await applyMoveControl({ phase: "freeze", token, ids: [id] });
					if (when === "before the rename")
						await appendAsOlderBuild(db, file, "appended", "another writer's turn");
					await renameAsOlderBuild(db, file, movedFile);
					if (when !== "before the rename") {
						await appendAsOlderBuild(db, movedFile, "appended", "another writer's turn");
					}
					const peer = (await db.row(movedFile))?.content;
					await expect(applyMoveControl({ phase: "moved", token, paths })).rejects.toThrow(
						`Cannot move session ${id}: another writer changed ${movedFile}`,
					);
					expect((await db.row(movedFile))?.content).toBe(peer);

					await storeAsOlderBuild(db, movedFile, own ?? "");
					await applyMoveControl({ phase: "moved", token, paths });
					await applyMoveControl({ phase: "thaw", token });
					manager.appendMessage(userTurn("after the move"));
					await manager.flush();
					expect({ file: manager.getSessionFile(), ...(await storedAt(db, movedFile)) }).toEqual({
						file: movedFile,
						id,
						parent: undefined,
						cwd: to,
						turns: ["before the move", "after the move"],
					});
				});
			}

			it("releases the writers once its exact bytes are back at the path the move gives it after a refused thaw", async () => {
				const { db, manager, id, file, movedFile, own, to, paths, token } = await movingSession(backend, {
					keyMoves: true,
				});

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await renameAsOlderBuild(db, file, movedFile);
				await applyMoveControl({ phase: "moved", token, paths });
				await appendAsOlderBuild(db, movedFile, "appended", "another writer's turn");
				await expect(applyMoveControl({ phase: "thaw", token })).rejects.toThrow(
					`Cannot move session ${id}: another writer changed ${movedFile}`,
				);

				await storeAsOlderBuild(db, movedFile, own ?? "");
				await applyMoveControl({ phase: "moved", token, paths });
				await expect(applyMoveControl({ phase: "thaw", token })).resolves.toBeUndefined();
				manager.appendMessage(userTurn("after the move"));
				await manager.flush();
				expect({ file: manager.getSessionFile(), ...(await storedAt(db, movedFile)) }).toEqual({
					file: movedFile,
					id,
					parent: undefined,
					cwd: to,
					turns: ["before the move", "after the move"],
				});
			});

			it("stays frozen when other bytes of the same length are back at the path the move gives it after a refused thaw", async () => {
				const { db, manager, id, file, movedFile, own, paths, token } = await movingSession(backend, {
					keyMoves: true,
				});
				const edited = (own ?? "").replace("a reply", "b reply");

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await renameAsOlderBuild(db, file, movedFile);
				await applyMoveControl({ phase: "moved", token, paths });
				await appendAsOlderBuild(db, movedFile, "appended", "another writer's turn");
				await expect(applyMoveControl({ phase: "thaw", token })).rejects.toThrow(
					`Cannot move session ${id}: another writer changed ${movedFile}`,
				);

				await storeAsOlderBuild(db, movedFile, edited);
				await expect(applyMoveControl({ phase: "thaw", token })).rejects.toThrow(
					`Cannot move session ${id}: another writer changed ${movedFile}`,
				);
				expect(() => manager.appendMessage(userTurn("after the move"))).toThrow("frozen");
				expect((await db.row(movedFile))?.content).toBe(edited);
			});

			it("goes on in a sibling when it claims its session again after another writer appended", async () => {
				const { db, manager, id, file, to, paths, token } = await movingSession(backend);

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await applyMoveControl({ phase: "moved", token, paths });
				await applyMoveControl({ phase: "thaw", token });
				await appendAsOlderBuild(db, file, "appended", "another writer's turn");
				const peer = (await db.row(file))?.content;
				await manager.claimOpenedSession();
				manager.appendMessage(userTurn("after the move"));
				await manager.flush();

				const sibling = manager.getSessionFile() ?? "";
				expect({
					peer: (await db.row(file))?.content === peer,
					moved: sibling !== file,
					...(await storedAt(db, sibling)),
				}).toEqual({
					peer: true,
					moved: true,
					id: manager.getSessionId(),
					parent: id,
					cwd: to,
					turns: ["before the move", "after the move"],
				});
			});

			it("leaves another writer's transcript at a draft's path when it drops the session after the move", async () => {
				const { db, manager, id, file, to, paths, token } = await movingSession(backend, { draft: true });

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await applyMoveControl({ phase: "moved", token, paths });
				await applyMoveControl({ phase: "thaw", token });
				const peer = transcript(id, "another writer's turn", to);
				await storeAsOlderBuild(db, file, peer);
				const dropped = await manager.dropSession(file).then(
					() => "dropped",
					(error: Error) => error.message,
				);

				expect({ dropped, peer: (await db.row(file))?.content }).toEqual({ dropped: "dropped", peer });
			});

			for (const second of ["is refused at its freeze", "rolls back"] as const) {
				it(`goes on in a sibling over another writer's turn when a second move ${second} before the first write`, async () => {
					const { db, manager, id, file, to, paths, token } = await movingSession(backend);
					const again = crypto.randomUUID();

					await applyMoveControl({ phase: "freeze", token, ids: [id] });
					await applyMoveControl({ phase: "moved", token, paths });
					await applyMoveControl({ phase: "thaw", token });
					if (second === "is refused at its freeze") {
						await appendAsOlderBuild(db, file, "appended", "another writer's turn");
						await expect(applyMoveControl({ phase: "freeze", token: again, ids: [id] })).rejects.toThrow(
							`Cannot move session ${id}: another writer changed ${file}`,
						);
						await applyMoveControl({ phase: "thaw", token: again });
					} else {
						await applyMoveControl({ phase: "freeze", token: again, ids: [id] });
						await applyMoveControl({ phase: "thaw", token: again });
						await appendAsOlderBuild(db, file, "appended", "another writer's turn");
					}
					const peer = (await db.row(file))?.content;
					manager.appendMessage(userTurn("after the move"));
					await manager.flush();

					const sibling = manager.getSessionFile() ?? "";
					expect({
						peer: (await db.row(file))?.content === peer,
						moved: sibling !== file,
						...(await storedAt(db, sibling)),
					}).toEqual({
						peer: true,
						moved: true,
						id: manager.getSessionId(),
						parent: id,
						cwd: to,
						turns: ["before the move", "after the move"],
					});
				});
			}

			it("reads nothing of another writer's turn when it claims its session again while an earlier claim leaves the path", async () => {
				const { db, store, manager, id, file, to, paths, token } = await movingSession(backend);

				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await applyMoveControl({ phase: "moved", token, paths });
				await applyMoveControl({ phase: "thaw", token });
				await appendAsOlderBuild(db, file, "appended", "another writer's turn");
				const peer = (await db.row(file))?.content;
				// The first claim waits for the store's writes at the path before it reads the row again, and once more
				// before it leaves the path for a sibling. That second wait holds until the second claim returned; the
				// second claim's own waits are not held, and a case that stops part way releases the first claim.
				const confirm = store.confirmWrites.bind(store);
				const leaving = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				cleanup.defer(() => release.resolve());
				let holding = true;
				let waits = 0;
				vi.spyOn(store, "confirmWrites").mockImplementation(async target => {
					if (holding && target === file && ++waits === 2) {
						leaving.resolve();
						await release.promise;
					}
					return confirm(target);
				});
				const first = manager.claimOpenedSession();
				let during: { waits: number; file: string | undefined };
				try {
					await Promise.race([leaving.promise, first]);
					during = { waits, file: manager.getSessionFile() };
					holding = false;
					await manager.claimOpenedSession();
				} finally {
					release.resolve();
					await first;
				}
				manager.appendMessage(userTurn("after the move"));
				await manager.flush();

				const sibling = manager.getSessionFile() ?? "";
				expect({
					during,
					peer: (await db.row(file))?.content === peer,
					moved: sibling !== file,
					...(await storedAt(db, sibling)),
				}).toEqual({
					during: { waits: 2, file },
					peer: true,
					moved: true,
					id: manager.getSessionId(),
					parent: id,
					cwd: to,
					turns: ["before the move", "after the move"],
				});
			});
		},
	);
}
