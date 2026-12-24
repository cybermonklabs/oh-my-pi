/**
 * A canonical-prefix `--resume` in the role's own directory takes the files the id table names there together with the
 * files whose generated names carry an id with that prefix, which the directory's load holds already (a build that
 * kept no id table wrote no row for them), judges each by its stored header, and opens the newest. Taking the table's
 * files first, and the named ones only when those match nothing, would open an older session over a newer one that
 * the table does not name.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const OLDER = "01a1f800-1111-7000-8000-0000000000d1";
const NEWER = "01a1f800-2222-7000-8000-0000000000d2";

for (const { adapter, url } of LEASE_BACKENDS) {
	it.skipIf(!url)(
		`a canonical prefix in the role's own directory opens the newest session it matches, whether or not the id table names it (${adapter})`,
		async () => {
			await using db = await openLeaseDb(adapter, url!);
			await using cleanup = new AsyncDisposableStack();
			useAgentDir(cleanup, db.dir.join("agent"));
			const cwd = db.dir.join("role");
			fs.mkdirSync(cwd, { recursive: true });
			const writer = await db.open({ claims: false, load: false });
			const storage = await db.open({ claims: false, load: false });
			const dir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
			const older = path.join(dir, `2026-12-05T00-00-01-000Z_${OLDER}.jsonl`);
			const newer = path.join(dir, `2026-12-05T00-00-02-000Z_${NEWER}.jsonl`);
			// Written in this order, the newer session has the later time.
			await writer.writeText(older, transcript(OLDER, "older session", cwd));
			await writer.writeText(newer, transcript(NEWER, "newer session", cwd));
			await writer.drain();
			// As an older build that kept no id table left it: the newer file has no id row.
			await db.sql(`DELETE FROM ${db.table}_ids WHERE path = @1`, [newer]);
			const found = await resolveResumableSession(OLDER.slice(0, 8), cwd, undefined, storage);
			expect(found?.session.path).toBe(newer);
		},
	);
}
