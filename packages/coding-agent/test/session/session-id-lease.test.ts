/**
 * A SQL session started with `--session-id` owns its lease. Another process's `--resume` waits and
 * moves off; `--session-id` waits and refuses without writing. After the holder closes, the same
 * `--session-id` command resumes the stored conversation. SQLite always; configured servers too.
 */
import { describe, expect, it } from "bun:test";
import { LEASE_BACKENDS, LeaseProcess, openLeaseDb } from "./sql-session-lease-fixture";

const ID = "01a1f500-0000-7000-8000-000000000001";
const RESUME_WAIT_MS = 35_000;

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`omp --session-id on SQL storage (${adapter})`, () => {
		it("takes the lease at its first write, so another process's resume of the id waits and moves off", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const config = { dsn: db.dsn, table: db.table, leaseTable: db.leaseTable };
			const dir = db.dir.join("sessions");
			const cwd = db.dir.path();
			await using first = await LeaseProcess.start(config, db.dir.join("first"));
			const started = await first.run({ op: "resume", args: ["--session-dir", dir, "--session-id", ID], cwd });
			expect([started.error, started.sessionId]).toEqual([undefined, ID]);
			if (adapter !== "sqlite") expect((await db.leases(ID)).map(lease => lease.pid)).toEqual([first.pid]);
			const before = await db.row(started.sessionFile ?? "");

			await using second = await LeaseProcess.start(config, db.dir.join("second"));
			const resumed = await second.run({
				op: "resume",
				args: ["--session-dir", dir, "--resume", ID],
				cwd,
				sessionStart: true,
			});
			expect(resumed.error).toBeUndefined();
			expect([resumed.sessionId === ID, resumed.sessionStartId === resumed.sessionId]).toEqual([false, true]);
			expect(await db.row(started.sessionFile ?? "")).toEqual(before);
			if (adapter !== "sqlite") expect(resumed.elapsedMs).toBeGreaterThanOrEqual(RESUME_WAIT_MS - 1000);

			await using third = await LeaseProcess.start(config, db.dir.join("third"));
			const refused = await third.run({ op: "resume", args: ["--session-dir", dir, "--session-id", ID], cwd });
			expect(refused.error).toContain(`Session "${ID}" is open in another running omp process.`);
			expect(await db.row(started.sessionFile ?? ""), "the refused launch wrote nothing").toEqual(before);
			expect(await db.paths(), "no session but the two of before").toHaveLength(2);

			await first.run({ op: "closeHeld" });
			await using fourth = await LeaseProcess.start(config, db.dir.join("fourth"));
			const reopened = await fourth.run({ op: "resume", args: ["--session-dir", dir, "--session-id", ID], cwd });
			expect([reopened.error, reopened.sessionId, reopened.sessionFile]).toEqual([
				undefined,
				ID,
				started.sessionFile,
			]);
			expect((await db.row(started.sessionFile ?? ""))?.content).toContain(`resumed by ${fourth.pid}`);
		}, 240_000);
	});
}
