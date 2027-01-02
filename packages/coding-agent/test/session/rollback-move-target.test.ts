/**
 * A move back (`rollbackMove`) resolves the session it moves and the key it moves it to after its last await, from
 * the session's current identity. A write during one of those awaits can find the session's lease lost and move the
 * session off to a sibling with a new id. The move back then carries the sibling under its own name, whose basename
 * names its own lease on SQL storage: never under the original session's key, whose basename names the original
 * session's lease, and never with a refusal that reads the journal the session left, or checks the key it left,
 * as its own.
 *
 * Each row moves a session from `source/` to `moved/`, then loses the lease and writes during one await of the move
 * back: the load of the source directory, the header read that checks the journal to move is the session's, and the
 * refresh and header read that check the destination key. The control runs the same move back with no loss, and it
 * goes back to the original key. On PostgreSQL and MySQL another store also takes the original session's lease over
 * and writes at the original key: the move back after a loss during any of those awaits still lands the sibling under
 * its own key, also when the loss comes while the move back reads the original key's header and finds the other
 * store's session there, and the control does not land. One row also sets a newer user title between the move and
 * the move back: once the move back carries the sibling under its own key, that title stands, live, in the header,
 * as the store keeps it, and in the journal's title slot and session header, not the snapshot's older one. SQLite
 * always; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionLeaseId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const SEED = "the turn before the move";
const LATE = "the write after the lease loss during the move back";
const OTHER = "a turn another process wrote at the original key";
const OLD_TITLE = "the title before the move";
const NEW_TITLE = "the title set between the move and the move back";

/** The keys of one row: the source directory, the session's key before the move, and its key after it. */
interface Keys {
	source: string;
	original: string;
	moved: string;
}

/** What one move back left: its outcome, the sibling a lost lease made, and the file and lease the manager names. */
interface MoveBack extends Keys {
	result: string;
	interleaved: boolean;
	sibling: string | undefined;
	siblingLease: string | undefined;
	file: string;
	id: string;
	fileLease: string | undefined;
	content: string;
	originalId: string;
	atOriginal: string | undefined;
	/**
	 * The session's title after the move back: live, in its header, as the store keeps it, and in the journal's title
	 * slot record and session header record.
	 */
	titles: {
		live: string | undefined;
		header: string | undefined;
		stored: string | null | undefined;
		slot: unknown;
		journal: unknown;
	};
}

/** One await of the move back, by the storage call it waits for: `hook` runs `interleave` once that call returns. */
interface MoveBackAwait {
	name: string;
	hook(storage: SqlSessionStorage, keys: Keys, interleave: () => Promise<void>): Disposable;
}

const LOAD: MoveBackAwait = {
	name: "the load of the source directory",
	hook(storage, keys, interleave) {
		const load = storage.load.bind(storage);
		const spy = spyOn(storage, "load").mockImplementation(async scope => {
			await load(scope);
			if (scope.dirs?.includes(keys.source)) await interleave();
		});
		return { [Symbol.dispose]: () => spy.mockRestore() };
	},
};

const AWAITS: MoveBackAwait[] = [
	LOAD,
	{
		name: "the header read of the journal to move",
		hook(storage, keys, interleave) {
			const read = storage.readStoredSlices.bind(storage);
			const spy = spyOn(storage, "readStoredSlices").mockImplementation(async (file, prefixBytes, suffixBytes) => {
				const slices = await read(file, prefixBytes, suffixBytes);
				if (file === keys.moved) await interleave();
				return slices;
			});
			return { [Symbol.dispose]: () => spy.mockRestore() };
		},
	},
	{
		name: "the refresh of the destination key",
		hook(storage, keys, interleave) {
			const refresh = storage.refresh.bind(storage);
			const spy = spyOn(storage, "refresh").mockImplementation(async scope => {
				await refresh(scope);
				if (scope?.paths?.includes(keys.original)) await interleave();
			});
			return { [Symbol.dispose]: () => spy.mockRestore() };
		},
	},
	{
		name: "the header read of the destination key",
		hook(storage, keys, interleave) {
			const read = storage.readStoredSlices.bind(storage);
			const spy = spyOn(storage, "readStoredSlices").mockImplementation(async (file, prefixBytes, suffixBytes) => {
				// The destination key holds nothing yet, so its read rejects: the write still lands while it waits.
				try {
					return await read(file, prefixBytes, suffixBytes);
				} finally {
					if (file === keys.original) await interleave();
				}
			});
			return { [Symbol.dispose]: () => spy.mockRestore() };
		},
	},
];

/** The `title` of the first record of `type` in a journal, or `undefined` when it has none or holds no title. */
function recordTitle(content: string, type: string): unknown {
	for (const line of content.split("\n")) {
		if (!line) continue;
		const record: unknown = JSON.parse(line);
		if (record && typeof record === "object" && "type" in record && record.type === type)
			return "title" in record ? record.title : undefined;
	}
	return undefined;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a move back resolves its target after its last await (${adapter})`, () => {
		/**
		 * Move a session from `source/` to `moved/` and back. With `during`, the session's lease is lost and a write
		 * lands while the move back waits for that await, so the write moves the session off to a sibling. With
		 * `occupied`, another store holds a live session at the original key before the move back starts. With
		 * `rename`, the session has a user title before the move and a newer one set between the move and the move back.
		 */
		async function moveBack({
			during,
			occupied = false,
			rename = false,
		}: {
			during?: MoveBackAwait;
			occupied?: boolean;
			rename?: boolean;
		}): Promise<MoveBack> {
			await using db = await openLeaseDb(adapter, url ?? "");
			await using scope = new AsyncDisposableStack();
			const storage = await db.open({ lease: STILL });
			const source = db.dir.join("source");
			const movedDir = db.dir.join("moved");
			const movedCwd = db.dir.join("moved-cwd");
			await fs.mkdir(movedCwd);
			const manager = SessionManager.create(db.dir.path(), source, storage, { suppressBreadcrumb: true });
			scope.defer(async () => {
				await manager.close().catch(() => undefined);
			});
			manager.appendMessage(userTurn(SEED));
			await manager.ensureOnDisk();
			if (rename) await manager.setSessionName(OLD_TITLE, "user");
			const before = manager.captureState();
			const original = before.sessionFile;
			if (!original) throw new Error("Expected the session's journal before the move");
			const originalId = manager.getSessionId();
			await manager.moveTo(movedCwd, movedDir);
			const moved = manager.getSessionFile() ?? "";
			expect(moved).toBe(path.join(movedDir, path.basename(original)));
			if (rename) await manager.setSessionName(NEW_TITLE, "user");
			if (occupied) {
				// The original key's basename names the original session's lease: another process writes there only once
				// it holds that lease, which it takes over here after this store's lease aged past its expiry.
				const peer = await db.open({ lease: STILL });
				await db.ageLease(originalId, STILL.expiryMs + 30_000);
				const release = await peer.acquireSessionClaim?.(originalId, original);
				if (!release) throw new Error("Expected the other store to take the original session's lease over");
				scope.defer(release);
				await peer.writeText(original, transcript(originalId, OTHER, db.dir.path()));
				await peer.drain();
			}

			let lost = false;
			let interleaved = false;
			let sibling: string | undefined;
			const claimLost = storage.sessionClaimLost?.bind(storage);
			const losses = spyOn(storage, "sessionClaimLost").mockImplementation(
				id => (lost && id === originalId) || claimLost?.(id) === true,
			);
			scope.defer(() => losses.mockRestore());
			if (during) {
				scope.use(
					during.hook(storage, { source, original, moved }, async () => {
						if (interleaved) return;
						interleaved = true;
						lost = true;
						try {
							manager.appendMessage(userTurn(LATE));
							await manager.ensureOnDisk();
							await manager.flush();
						} finally {
							lost = false;
						}
						sibling = manager.getSessionFile();
					}),
				);
			}

			const result = await manager.rollbackMove(before).then(
				() => "resolved",
				(error: Error) => error.message,
			);
			const file = manager.getSessionFile() ?? "";
			const id = manager.getSessionId();
			const row = await db.row(file);
			const content = row?.content ?? "";
			return {
				result,
				interleaved,
				sibling,
				siblingLease: sibling === undefined ? undefined : sessionLeaseId(sibling),
				file,
				id,
				fileLease: sessionLeaseId(file),
				content,
				originalId,
				original,
				moved,
				source,
				atOriginal: (await db.row(original))?.content,
				titles: {
					live: manager.getSessionName(),
					header: manager.captureState().header.title,
					stored: row?.title,
					slot: recordTitle(content, "title"),
					journal: recordTitle(content, "session"),
				},
			};
		}

		/** What a move back that carried the sibling under its own key leaves. */
		function siblingMovedBack(back: MoveBack) {
			expect(back.interleaved).toBe(true);
			expect(back.sibling).not.toBe(back.moved);
			return {
				result: back.result,
				newId: back.id !== back.originalId,
				siblingLease: back.siblingLease === back.id,
				file: back.file === path.join(back.source, path.basename(back.sibling ?? "")),
				fileLease: back.fileLease === back.id,
				seed: back.content.includes(SEED),
				late: back.content.includes(LATE),
			};
		}

		const MOVED_BACK = {
			result: "resolved",
			newId: true,
			siblingLease: true,
			file: true,
			fileLease: true,
			seed: true,
			late: true,
		};

		it.each(AWAITS)("moves the sibling back under its own key when its lease is lost during $name", async during => {
			const back = await moveBack({ during });
			// If this fails with `fileLease` false, the move back chose its target before the await, and the sibling's
			// journal landed under the key that names the original session's lease. If it fails with a refusal, the
			// move back read the journal the session left as the one it moves.
			expect({ ...siblingMovedBack(back), atOriginal: back.atOriginal }).toEqual({
				...MOVED_BACK,
				atOriginal: undefined,
			});
		});

		it("keeps a title set between the move and the move back when the move back carries the sibling under its own key", async () => {
			const back = await moveBack({ during: LOAD, rename: true });
			// If this fails with the sibling's facts, the move back named the snapshot's file and id; if it fails with a
			// title, the move back put the snapshot's older title back over the one set after it.
			expect({ ...siblingMovedBack(back), titles: back.titles }).toEqual({
				...MOVED_BACK,
				titles: { live: NEW_TITLE, header: NEW_TITLE, stored: NEW_TITLE, slot: NEW_TITLE, journal: NEW_TITLE },
			});
		});

		it("moves the session back to its original key when no lease is lost (control)", async () => {
			const back = await moveBack({});
			expect({
				result: back.result,
				interleaved: back.interleaved,
				file: back.file,
				id: back.id,
				fileLease: back.fileLease,
				seed: back.content.includes(SEED),
			}).toEqual({
				result: "resolved",
				interleaved: false,
				file: back.original,
				id: back.originalId,
				fileLease: back.originalId,
				seed: true,
			});
		});

		// Another store's lease needs a lease row: SQLite's lease is an OS lock, which one process cannot contend.
		for (const during of AWAITS) {
			it.skipIf(adapter === "sqlite")(
				`moves the sibling back under its own key when another process holds the original key and the lease is lost during ${during.name}`,
				async () => {
					const back = await moveBack({ during, occupied: true });
					// If this fails with a refusal, the move back checked the key it named before the await, which another
					// process holds, rather than the sibling's own key.
					expect({ ...siblingMovedBack(back), other: back.atOriginal?.includes(OTHER) }).toEqual({
						...MOVED_BACK,
						other: true,
					});
				},
			);
		}

		it.skipIf(adapter === "sqlite")(
			"does not move the session back onto the original key another process holds (control)",
			async () => {
				const back = await moveBack({ occupied: true });
				expect({
					landed: back.result === "resolved",
					file: back.file,
					id: back.id,
					other: back.atOriginal?.includes(OTHER),
				}).toEqual({ landed: false, file: back.moved, id: back.originalId, other: true });
			},
		);
	});
}
