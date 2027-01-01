import { expect, it } from "bun:test";
import { ROW_LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";
import { ID } from "./sql-lease-commit-gate";

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const mode of ["ordinary", "detached"]) {
		it.skipIf(!url)(
			`${adapter}: clean process exit removes a ${mode} lease`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const child = Bun.spawn(
					[process.execPath, `${import.meta.dir}/sql-lease-exit-child.ts`, db.table, db.leaseTable, mode],
					{
						env: { ...process.env, FN_DSN: db.dsn },
						stdout: "pipe",
						stderr: "pipe",
						signal: AbortSignal.timeout(20_000),
					},
				);
				const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
				if (code !== 0 || !stdout.includes("one row before exit")) {
					throw new Error(`UNKNOWN: child did not exit after observing its lease: ${code}\n${stdout}\n${stderr}`);
				}
				expect({ rowsAfterExit: (await db.leases(ID)).length }).toEqual({ rowsAfterExit: 0 });
			},
			25_000,
		);
	}
}
