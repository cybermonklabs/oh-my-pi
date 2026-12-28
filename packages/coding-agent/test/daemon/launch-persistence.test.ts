import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { projectScope } from "../../src/daemon/protocol";
import { shProc, TestDaemon } from "../fixtures/daemon-proc-harness";

function refuseLaunchRows(dbPath: string): void {
	using db = new Database(dbPath);
	db.run(`CREATE TRIGGER refuse_launch BEFORE INSERT ON units
		WHEN NEW.pid IS NULL AND json_extract(NEW.snapshot, '$.state') IN ('starting', 'running')
		BEGIN SELECT RAISE(ABORT, 'test refused launch row'); END`);
}

describe.skipIf(process.platform === "win32")("daemon launch persistence", () => {
	it("rejects an open without starting its program when the launch row cannot be recorded", async () => {
		const { daemon, conn } = await TestDaemon.start();
		try {
			refuseLaunchRows(daemon.dbPath);
			const marker = Bun.file(path.join(daemon.root, "launches"));
			const proc = shProc("echo launched >> launches; echo ready; exec sleep 30", daemon.root, {
				ready: { log: "^ready$", timeoutMs: 5_000 },
			});
			const error = await conn
				.openProc("svc", proc, { scope: projectScope(daemon.root), awaitReady: true })
				.then(() => undefined, errorMessage);
			expect({ error, started: await marker.exists() }).toEqual({
				error: expect.stringContaining("test refused launch row"),
				started: false,
			});
		} finally {
			await daemon.dispose();
		}
	}, 60_000);

	it("rejects a restart without launching a replacement when its new row cannot be recorded", async () => {
		const { daemon, conn } = await TestDaemon.start();
		try {
			const marker = Bun.file(path.join(daemon.root, "launches"));
			const proc = shProc("echo launched >> launches; echo ready; exec sleep 30", daemon.root, {
				ready: { log: "^ready$", timeoutMs: 5_000 },
			});
			const { unit } = await conn.openProc("svc", proc, { scope: projectScope(daemon.root), awaitReady: true });
			refuseLaunchRows(daemon.dbPath);
			const error = await conn.request({ op: "restart", unit: unit.id }).then(() => undefined, errorMessage);
			expect({ error, launches: await marker.text() }).toEqual({
				error: expect.stringContaining("test refused launch row"),
				launches: "launched\n",
			});
		} finally {
			await daemon.dispose();
		}
	}, 60_000);
});
