/**
 * A second SQL store instance whose manager opens a session another store's manager holds, both stores claiming
 * sessions (`claims: true`, as the CLI builds them) on a database whose claims are lease rows: the second manager's
 * first write moves the session to a sibling instead of writing the held one. PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, userTurn } from "./sql-session-lease-fixture";

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a second store's manager of a session another store holds (${adapter})`, () => {
		it("moves the session to a sibling at its first write, and leaves the held session's row as the holder wrote it", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const holderStore = await db.open({ lease: STILL });
			const holder = SessionManager.create(db.dir.path(), path.join(db.dir.path(), "sessions"), holderStore);
			holder.appendMessage(createAssistantMessage("the holder's turn"));
			await holder.flush();
			const file = holder.getSessionFile() ?? "";
			const held = (await db.row(file))?.content;

			const secondStore = await db.open({ lease: STILL });
			const second = await SessionManager.open(file, path.dirname(file), secondStore, { suppressBreadcrumb: true });
			second.appendMessage(userTurn("the second store's turn"));
			await second.flush().catch(() => undefined);
			const movedTo = second.getSessionFile();
			const stored = (await db.row(file))?.content;
			await second.close().catch(() => undefined);
			await holder.close();

			expect({ moved: movedTo !== file, heldRowUnchanged: stored === held }).toEqual({
				moved: true,
				heldRowUnchanged: true,
			});
		}, 60_000);
	});
}
