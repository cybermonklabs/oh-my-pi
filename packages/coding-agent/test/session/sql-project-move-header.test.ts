/**
 * A project move of a session under `session.storage: sql` checks the session's header where the store keeps it, not
 * in a file on disk, which such a session does not have. The move goes through for the session's own header and is
 * refused for another session's header at its path. A transcript another writer stores at the path after a phase
 * of the move read the header keeps its bytes: the thaw reads the header again after the adoption, and the first
 * write after the thaw meets the size the session holds. Runs against SQLite always, and against PostgreSQL and MySQL
 * or MariaDB when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a throwaway database. Every test uses
 * its own tables.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { applyMoveControl } from "@oh-my-pi/pi-coding-agent/session/live-project-move";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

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

/**
 * A database of `backend`'s server, a session of one of its stores with one stored exchange, in the first of two project
 * directories, the move of the first onto the second, the session's stored bytes, another session's transcript, and a
 * move token. When the test ends the move thaws, the session closes, and then the database goes.
 */
async function movingSession(backend: (typeof LEASE_BACKENDS)[number]) {
	const { adapter, url } = backend;
	const db = await openLeaseDb(adapter, url ?? "");
	cleanup.defer(() => db[Symbol.asyncDispose]());
	useAgentDir(cleanup, db.dir.join("agent"));
	const store = await db.open({ lease: STILL });
	const from = db.dir.join("project-a");
	const to = db.dir.join("project-b");
	fs.mkdirSync(from, { recursive: true });
	fs.mkdirSync(to, { recursive: true });
	const manager = SessionManager.create(from, db.dir.join("sessions"), store, { suppressBreadcrumb: true });
	cleanup.defer(() => manager.close().catch(() => {}));
	manager.appendMessage(userTurn("before the move"));
	manager.appendMessage(assistant("a reply"));
	await manager.flush();
	const file = manager.getSessionFile();
	const own = file && (await db.row(file))?.content;
	if (!file || !own) throw new Error("the session has no row");
	const token = crypto.randomUUID();
	cleanup.defer(async () => {
		// A test that stopped part way can leave the move frozen over another transcript: the session's bytes go back.
		const thaw = () => applyMoveControl({ phase: "thaw", token });
		await thaw()
			.catch(() => storeAsOlderBuild(db, file, own).then(thaw))
			.catch(() => {});
	});
	const other = transcript(Bun.randomUUIDv7(), "a turn of another session", to);
	return { db, store, manager, id: manager.getSessionId(), file, own, other, to, paths: [{ from, to }], token };
}

/**
 * `store`, whose next head read after `arm()` stores `text` at `file` through another store once it is back, before
 * its caller sees it; `stored()` counts those writes.
 */
function storeAfterNextHeadRead(db: LeaseDb, store: SqlSessionStorage, file: string, text: string) {
	let armed = false;
	let stored = 0;
	const afterRead = async <T>(read: Promise<T>): Promise<T> => {
		const result = await read;
		if (armed) {
			armed = false;
			await storeAsOlderBuild(db, file, text);
			stored++;
		}
		return result;
	};
	const readStoredSlices = store.readStoredSlices.bind(store);
	vi.spyOn(store, "readStoredSlices").mockImplementation((...args) => afterRead(readStoredSlices(...args)));
	const readStoredHeads = store.readStoredHeads.bind(store);
	vi.spyOn(store, "readStoredHeads").mockImplementation((...args) => afterRead(readStoredHeads(...args)));
	return {
		arm: () => {
			armed = true;
		},
		stored: () => stored,
	};
}

/** The stored content at `file`, its header, and whether it holds a turn from before the move and one from after. */
async function storedAt(db: LeaseDb, file: string) {
	const content = (await db.row(file))?.content ?? "";
	const header = sessionHeaderFromPrefix(Buffer.from(content))?.header;
	return {
		id: header?.id,
		parent: header?.parentSession,
		cwd: header?.cwd,
		turns: ["before the move", "after the move"].filter(turn => content.includes(turn)),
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

			await storeAsOlderBuild(db, file, own);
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
			const replacing = storeAfterNextHeadRead(db, store, file, other);

			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			replacing.arm();
			await applyMoveControl({ phase: "moved", token, paths });
			expect({ stored: replacing.stored(), cwd: manager.getRecordedCwd() }).toEqual({ stored: 1, cwd: to });
			await expect(applyMoveControl({ phase: "thaw", token })).rejects.toThrow(
				`Cannot identify session ${id} at ${file}`,
			);
			expect(() => manager.appendMessage(userTurn("while another transcript is there"))).toThrow("frozen");
			expect((await db.row(file))?.content).toBe(other);

			await storeAsOlderBuild(db, file, own);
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
			const replacing = storeAfterNextHeadRead(db, store, file, other);

			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			await applyMoveControl({ phase: "moved", token, paths });
			replacing.arm();
			await applyMoveControl({ phase: "thaw", token });
			expect(replacing.stored()).toBe(1);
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
	});
}
