/**
 * A project move of a session under `session.storage: sql` checks the session's header where the store keeps it, not
 * in a file on disk, which such a session does not have. Each check (the freeze, the moved phase and the thaw) reads
 * the header's session id and the revision of the row those bytes came from, in one read of the store. The move goes
 * through for the session's own header. It is refused for another session's header at the path, for a draft whose
 * path another store filled, and for a row another writer changed after the session last wrote it, unless that row
 * holds the session's own bytes again. The adoption pins the revision the moved phase read, so the first write after
 * the thaw is compared with it, by its tag, under the row lock: another writer's bytes stay, whether they came before
 * the thaw's read (the thaw refuses, and the writers stay parked) or after it (the session goes on in a sibling). Some
 * cases move the session's row to its new path, as a coordinator that moves a SQL session's row with its project
 * would, so the session holds no pin of the new path before the adoption. Runs against SQLite always, and against
 * PostgreSQL and MySQL or MariaDB when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a throwaway
 * database. Every test uses its own tables.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyMoveControl } from "@oh-my-pi/pi-coding-agent/session/live-project-move";
import { remapMovePath } from "@oh-my-pi/pi-coding-agent/session/move-control";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import {
	appendAsOlderBuild,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	STILL,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

let cleanup: AsyncDisposableStack;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanup.disposeAsync();
});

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
}

/**
 * A database of `backend`'s server, a session of one of its stores, in the first of two project directories, with one
 * stored exchange (none for a draft), the move of the first directory onto the second, the session's stored bytes,
 * another session's transcript, and a move token. When the test ends the move thaws, the session closes, and then the
 * database goes.
 */
async function movingSession(backend: (typeof LEASE_BACKENDS)[number], options: MovingOptions = {}) {
	const { adapter, url } = backend;
	const db = await openLeaseDb(adapter, url ?? "");
	cleanup.defer(() => db[Symbol.asyncDispose]());
	useAgentDir(cleanup, db.dir.join("agent"));
	const store = await db.open({ lease: STILL });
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
	const paths = [{ from, to }];
	const token = crypto.randomUUID();
	cleanup.defer(async () => {
		// A case that stopped part way can leave this runtime frozen, and no later case could freeze it. The session's
		// own bytes go back where the moved phase reads them (a draft's path is emptied), the session's store reads its
		// index again, and the moved phase and the thaw run again. A pin that knows no bytes never names another
		// writer's row, so last the case pins the row there for the session.
		const at = () => remapMovePath(manager.getSessionFile() ?? file, paths);
		const finish = async () => {
			await store.refresh();
			await applyMoveControl({ phase: "moved", token, paths });
			await applyMoveControl({ phase: "thaw", token });
		};
		await applyMoveControl({ phase: "thaw", token })
			.catch(async () => {
				if (own === undefined) await removeAsOlderBuild(db, at());
				else await storeAsOlderBuild(db, at(), own);
				await finish();
			})
			.catch(async () => {
				const revision = await store.readStoredRevision?.(at());
				if (revision && revision !== "absent") {
					store.pinRevision?.(at(), { size: revision.size, tag: revision.tag }, manager);
				}
				await finish();
			})
			.catch(() => {});
	});
	const other = transcript(Bun.randomUUIDv7(), "a turn of another session", to);
	const movedFile = remapMovePath(file, paths);
	return { db, store, manager, id: manager.getSessionId(), file, movedFile, own, other, to, paths, token };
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
				if (keyMoves) {
					await renameAsOlderBuild(db, file, movedFile);
					// This build reads the header through the store's cached index, which does not hold a key another
					// store made: the case loads it, so the row shows what the move does after its check found the header.
					await store.refresh();
				}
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
				if (keyMoves) {
					await renameAsOlderBuild(db, file, movedFile);
					// This build reads the header through the store's cached index, which does not hold a key another
					// store made: the case loads it, so the row shows what the move does after its check found the header.
					await store.refresh();
				}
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
