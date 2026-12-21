/**
 * Two SQL store instances of one process on one database, both claiming sessions (`claims: true`, as the CLI builds
 * them): a manager of the second store that opens a session the first store's manager holds moves the session to a
 * sibling at its first write instead of writing the held one, as a manager of another process does. Once the first
 * store lets the session go (its manager closes, its claim is lost and let go, or the store gives back every claim it
 * holds), a manager of a new store of the process writes the session itself. A SQLite file always, whose claim is an
 * OS lock that never refuses the process holding it; PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, transcript, userTurn } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000000e1";
const OTHER = "01a1f100-0000-7000-8000-0000000000e2";

/** A session a manager of a store of its own holds: it wrote one turn there. */
async function heldSession(db: LeaseDb) {
	const store = await db.open({ lease: STILL });
	const holder = SessionManager.create(db.dir.path(), path.join(db.dir.path(), "sessions"), store);
	holder.appendMessage(createAssistantMessage("the holder's turn"));
	await holder.flush();
	return { store, holder, file: holder.getSessionFile() ?? "" };
}

/** Whether a manager of a new store moved `file`'s session at its first write, and whether its turn landed in `file`. */
async function writeFromNewStore(db: LeaseDb, file: string, text: string) {
	const store = await db.open({ lease: STILL });
	const manager = await SessionManager.open(file, path.dirname(file), store, { suppressBreadcrumb: true });
	manager.appendMessage(userTurn(text));
	await manager.flush().catch(() => undefined);
	const movedTo = manager.getSessionFile();
	await manager.close().catch(() => undefined);
	return { moved: movedTo !== file, wroteFile: ((await db.row(file))?.content ?? "").includes(text) };
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(
		`a second store's manager of a session another store of the process holds (${adapter})`,
		() => {
			it("moves the session to a sibling at its first write, and leaves the held session's row as the holder wrote it", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { holder, file } = await heldSession(db);
				const held = (await db.row(file))?.content;

				const second = await writeFromNewStore(db, file, "the second store's turn");
				const stored = (await db.row(file))?.content;
				await holder.close();

				expect({ moved: second.moved, heldRowUnchanged: stored === held }).toEqual({
					moved: true,
					heldRowUnchanged: true,
				});
			}, 60_000);

			it("writes the session once the holding manager closed", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { store, holder, file } = await heldSession(db);
				await holder.close();
				await store.drain();

				expect(await writeFromNewStore(db, file, "after the holder closed")).toEqual({
					moved: false,
					wroteFile: true,
				});
			}, 60_000);

			it("writes the session once the holding store's claim is lost and let go", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const store = await db.open({ lease: STILL });
				const dir = db.dir.join("sessions");
				const file = path.join(dir, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
				// Another file of this session, under its lease, that another session's journal was moved onto: a claim of
				// this session there is lost.
				const taken = path.join(dir, `2026-11-17T00-00-01-000Z_${ID}.jsonl`);
				await store.writeText(file, transcript(ID, "before"));
				await store.writeText(taken, transcript(OTHER, "another session"));
				await store.drain();
				const lost = Promise.withResolvers<boolean>();
				// As SessionManager does on a loss: it lets the lost claim go.
				const release = store.claimSession?.(ID, taken, {
					writer: true,
					onLost: () => {
						lost.resolve(store.sessionClaimLost?.(ID) === true);
						release?.();
					},
				});
				const reportedLost = await lost.promise;
				await store.drain();

				expect({ reportedLost, taken: await writeFromNewStore(db, file, "after the claim was lost") }).toEqual({
					reportedLost: true,
					taken: { moved: false, wroteFile: true },
				});
			}, 60_000);

			it("writes the session once the holding store gave back every claim it holds", async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { store, holder, file } = await heldSession(db);
				await store.releaseHeldClaims?.();

				const taken = await writeFromNewStore(db, file, "after the holding store let go");
				await holder.close().catch(() => undefined);

				expect(taken).toEqual({ moved: false, wroteFile: true });
			}, 60_000);
		},
	);
}
