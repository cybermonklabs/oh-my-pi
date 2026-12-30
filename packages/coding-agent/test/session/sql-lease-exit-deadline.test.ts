/**
 * An exit that ends before the store's exit release starts: the lease row stays, and the exit names its session
 * and path. A clean exit whose cleanup pass ends at its deadline (a callback that runs before the release never
 * settles) says so beside the pass's own deadline line, also for a lease taken while that pass runs; a fatal
 * error's forced exit and a bare `process.exit` name it too, also a bare `process.exit` during a keep-alive
 * cleanup, which leaves the exit-only release to an exit pass that never runs, whether the lease was taken
 * before that cleanup or while it runs. The control lets that callback return, so the release runs and leaves
 * no row.
 */
import { expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FILE, ID } from "./sql-lease-commit-gate";
import { openLeaseDb, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

const mysql = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
const NAMES = {
	returns: "control: a clean exit after a returned dispose releases its lease",
	stalled: "a clean exit whose cleanup deadline passed before the lease release names the lease it left",
	"late-stalled": "a lease taken while the cleanup pass runs is named when that pass's deadline passes",
	fatal: "a fatal error's forced exit before the lease release names the lease it left",
	"process-exit": "a bare process.exit names the lease it left",
	"keepalive-exit": "a bare process.exit during a keep-alive cleanup names the lease it left",
	"keepalive-late-exit": "a bare process.exit during a keep-alive cleanup names a lease taken while it runs",
} as const;

for (const mode of [
	"returns",
	"stalled",
	"late-stalled",
	"fatal",
	"process-exit",
	"keepalive-exit",
	"keepalive-late-exit",
] as const) {
	it.skipIf(!mysql?.url)(
		`mysql: ${NAMES[mode]}`,
		async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			const directory = await mkdtemp(path.join(os.tmpdir(), "sql-lease-exit-deadline-"));
			try {
				const child = Bun.spawn(
					[
						process.execPath,
						`${import.meta.dir}/sql-lease-exit-deadline-child.ts`,
						db.table,
						db.leaseTable,
						mode,
						directory,
					],
					{
						env: { ...process.env, SQL_LEASE_EXIT_DEADLINE_DSN: db.dsn },
						stdout: "pipe",
						stderr: "pipe",
						signal: AbortSignal.timeout(25_000),
					},
				);
				const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
				const reached =
					stdout.includes(`SQL-LEASE-EXIT-DEADLINE exiting ${mode}`) &&
					(mode === "process-exit" || stdout.includes("SQL-LEASE-EXIT-DEADLINE earlier dispose started"));
				if (code !== (mode === "fatal" ? 1 : 0) || !reached) {
					throw new Error(`UNKNOWN: child never exercised its exit: ${code}\n${stdout}\n${stderr}`);
				}
				const files = (await readdir(directory)).filter(name => name.endsWith(".log"));
				const logs = (await Promise.all(files.map(name => Bun.file(path.join(directory, name)).text()))).join("\n");
				expect(logs, "UNKNOWN: no child log witness").toContain("SQL-LEASE-EXIT-DEADLINE log witness");
				const left = (await db.leases(ID)).length;
				const named = logs
					.split("\n")
					.some(line => line.includes(ID) && line.includes(FILE) && /left a session lease/i.test(line));
				const generic = /Cleanup deadline exceeded/i.test(logs + stderr);
				console.log("EXIT-DEADLINE", JSON.stringify({ mode, code, left, named, generic }));
				if (mode === "returns") expect({ left, named, generic }).toEqual({ left: 0, named: false, generic: false });
				else {
					if (mode === "stalled" || mode === "late-stalled") {
						expect(generic, "UNKNOWN: the earlier cleanup deadline was not observed").toBe(true);
					}
					expect({ left, named }).toEqual({ left: 1, named: true });
				}
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
		32_000,
	);
}
