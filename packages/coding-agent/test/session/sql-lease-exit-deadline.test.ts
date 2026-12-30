/**
 * An exit that ends before the store's exit release starts: the lease row stays, and the exit names its session
 * and path. A clean exit whose cleanup pass ends at its deadline (a callback that runs before the release never
 * settles) says so beside the pass's own deadline line, also for a lease taken while that pass runs; a fatal
 * error's forced exit and a bare `process.exit` name it too, also a bare `process.exit` during a keep-alive
 * cleanup, which leaves the exit-only release to an exit pass that never runs, whether the lease was taken
 * before that cleanup or while it runs, and also once the cleanup's other callbacks have settled and its
 * `afterOthers` callbacks have started (the exit-only release is skipped there, never started). The control lets
 * that callback return, so the release runs and leaves no row.
 *
 * With the process handlers installed, which arm the kernel's alarm, a SIGTERM or an `exitAfterCleanup` during a
 * keep-alive cleanup whose callback never settles reserves an exit pass that keeps the keep-alive pass's deadline:
 * the lease is named, and the process exits with its own status, before the alarm ends it (status 142). A signal
 * that comes as the cleanup starts is the case that raced the alarm; signals 300 and 700 ms later are controls.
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
	"keepalive-afterothers-exit":
		"a bare process.exit during a keep-alive cleanup whose afterOthers callbacks started names the lease it left",
	"keepalive-sigterm": "a SIGTERM as a keep-alive cleanup starts names the lease before the kernel's alarm",
	"keepalive-sigterm-300": "control: a SIGTERM 300 ms into a keep-alive cleanup names the lease it left",
	"keepalive-sigterm-700": "control: a SIGTERM 700 ms into a keep-alive cleanup names the lease it left",
	"keepalive-quit": "an exitAfterCleanup as a keep-alive cleanup starts names the lease before the kernel's alarm",
} as const;

for (const mode of [
	"returns",
	"stalled",
	"late-stalled",
	"fatal",
	"process-exit",
	"keepalive-exit",
	"keepalive-late-exit",
	"keepalive-afterothers-exit",
	"keepalive-sigterm",
	"keepalive-sigterm-300",
	"keepalive-sigterm-700",
	"keepalive-quit",
] as const) {
	it.skipIf(!mysql?.url)(
		`mysql: ${NAMES[mode]}`,
		async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			const directory = await mkdtemp(path.join(os.tmpdir(), "sql-lease-exit-deadline-"));
			try {
				const begun = performance.now();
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
						signal: AbortSignal.timeout(45_000),
					},
				);
				const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
				const elapsed = Math.round(performance.now() - begun);
				const reached =
					stdout.includes(`SQL-LEASE-EXIT-DEADLINE exiting ${mode}`) &&
					(mode === "process-exit" || stdout.includes("SQL-LEASE-EXIT-DEADLINE earlier dispose started"));
				if (!reached) throw new Error(`UNKNOWN: child never exercised its exit: ${code}\n${stdout}\n${stderr}`);
				// SIGTERM's own status; the kernel's alarm would end the process with 142 (128 + SIGALRM).
				const status = mode === "fatal" ? 1 : mode.startsWith("keepalive-sigterm") ? 143 : 0;
				const files = (await readdir(directory)).filter(name => name.endsWith(".log"));
				const logs = (await Promise.all(files.map(name => Bun.file(path.join(directory, name)).text()))).join("\n");
				expect(logs, "UNKNOWN: no child log witness").toContain("SQL-LEASE-EXIT-DEADLINE log witness");
				const left = (await db.leases(ID)).length;
				const named = logs
					.split("\n")
					.some(line => line.includes(ID) && line.includes(FILE) && /left a session lease/i.test(line));
				const generic = /Cleanup deadline exceeded/i.test(logs + stderr);
				console.log("EXIT-DEADLINE", JSON.stringify({ mode, code, elapsed, left, named, generic }));
				if (mode === "returns") {
					expect({ code, left, named, generic }).toEqual({ code: status, left: 0, named: false, generic: false });
				} else {
					if (mode === "stalled" || mode === "late-stalled") {
						expect(generic, "UNKNOWN: the earlier cleanup deadline was not observed").toBe(true);
					}
					expect({ code, left, named }).toEqual({ code: status, left: 1, named: true });
				}
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
		55_000,
	);
}
