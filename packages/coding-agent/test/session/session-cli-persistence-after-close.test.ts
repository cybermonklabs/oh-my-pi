/**
 * A session the CLI resumed by id (`omp --resume <id>`, through `createSessionManager`) is on disk after its close,
 * whether it is stored in the role's own directory, which the start loaded, or in another project's directory, whose
 * key the close let go of and the check reads again. SQLite always; PostgreSQL and MariaDB where
 * `OMP_TEST_SQL_POSTGRES_URL` and `OMP_TEST_SQL_MYSQL_URL` name throwaway servers.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistant } from "../helpers/refusing-session-stores";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, userTurn } from "./sql-session-lease-fixture";

const stored = (id: string, cwd: string): string =>
	`${JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-12-05T00:00:00.000Z" })}\n${JSON.stringify(
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-05T00:00:01.000Z",
			message: { role: "user", content: "stored turn", timestamp: 1 },
		},
	)}\n`;
const ID = "01a1f100-0000-7000-8000-0000000000e9";

for (const { adapter, url } of LEASE_BACKENDS) {
	for (const where of ["another project's directory", "the role's own directory"] as const) {
		it.skipIf(!url)(`a session resumed by id from ${where} is on disk after close (${adapter})`, async () => {
			await using db = await openLeaseDb(adapter, url!);
			await using cleanup = new AsyncDisposableStack();
			useAgentDir(cleanup, db.dir.join("agent"));
			const previous = defaultSessionStorage();
			cleanup.defer(() => setDefaultSessionStorage(previous));
			const cwd = db.dir.join("role");
			const elsewhere = db.dir.join("other");
			fs.mkdirSync(cwd, { recursive: true });
			fs.mkdirSync(elsewhere, { recursive: true });
			const writer = await db.open({ claims: false, load: false });
			const storage = await db.open({ load: false });
			setDefaultSessionStorage(storage);
			const home = where === "the role's own directory" ? cwd : elsewhere;
			const file = path.join(SessionManager.getDefaultSessionDir(home), `2026-12-05T00-00-00-001Z_${ID}.jsonl`);
			await writer.writeText(file, stored(ID, home));
			await writer.drain();
			const manager = await createSessionManager(
				parseArgs(["--resume", ID]),
				cwd,
				Settings.isolated({ "marketplace.autoUpdate": "off" }),
			);
			if (!manager) throw new Error("no manager");
			manager.appendMessage(userTurn("a new turn"));
			manager.appendMessage(assistant("a new reply"));
			await manager.flush();
			const beforeClose = await manager.isSessionOnDisk();
			await manager.close();
			const afterClose = await manager.isSessionOnDisk();
			const written = ((await db.row(file))?.content ?? "").includes("a new reply");
			console.log(
				"AFTER_CLOSE",
				adapter,
				where,
				JSON.stringify({ opened: manager.getSessionFile() === file, written, beforeClose, afterClose }),
			);
			expect(manager.getSessionFile()).toBe(file);
			expect(written).toBe(true);
			expect(afterClose).toBe(true);
		});
	}
}
