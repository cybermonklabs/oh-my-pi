// A real process exit with a lease row still in the table: whichever release holds it, ordinary or late,
// the exit says which session it left. A clean exit that leaves a live lease and says nothing is the case
// this row stands against.
import { expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { ID } from "./sql-lease-commit-gate";
import { ROW_LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const mysql = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
for (const mode of ["claim reply pending", "claim reply arrived"]) {
	it.skipIf(!mysql?.url)(
		`mysql: exiting with a live row reports it when ${mode}`,
		async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			const directory = await mkdtemp(path.join(os.tmpdir(), "omp-hv-exit-"));
			try {
				const child = Bun.spawn(
					[
						process.execPath,
						`${import.meta.dir}/sql-lease-exit-report-child.ts`,
						db.table,
						db.leaseTable,
						mode,
						directory,
					],
					{
						env: { ...process.env, FN_DSN: db.dsn },
						stdout: "pipe",
						stderr: "pipe",
						signal: AbortSignal.timeout(25_000),
					},
				);
				const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
				if (code !== 0 || !stdout.includes("HV one row before exit")) {
					throw new Error(`UNKNOWN: exit did not run on a live lease: ${code}\n${stdout}\n${stderr}`);
				}
				const rowCount = (await db.leases(ID)).length;
				expect(rowCount).toBe(1);
				if (mode === "claim reply arrived") {
					expect(stdout).toContain("HV claim callback completed");
					expect(stdout).toContain("HV DELETE held before send");
				}
				const logFiles = (await readdir(directory)).filter(file => file.endsWith(".log"));
				const logs = (await Promise.all(logFiles.map(file => Bun.file(path.join(directory, file)).text()))).join(
					"\n",
				);
				expect(logs, "UNKNOWN: the child log did not contain the witness").toContain("HV log file witness");
				const warning = logs
					.split("\n")
					.find(
						line =>
							line.includes(ID) &&
							/outlasted the exit|stopped waiting to release|could not release a session lease/.test(line),
					);
				console.log(
					"HV EXIT",
					JSON.stringify({ mode, code, rowCount, logFiles: logFiles.length, warning: warning ?? "absent" }),
				);
				expect(warning, "a clean exit with a live lease must name the unconfirmed release").toBeDefined();
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
		35_000,
	);
}
