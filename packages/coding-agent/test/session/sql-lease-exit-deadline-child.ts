/**
 * Child of `sql-lease-exit-deadline.test.ts`: a MySQL store holds one lease row, and the process exits before the
 * store's exit release starts. `returns` (the control) and `stalled` exit cleanly after a cleanup callback that
 * runs before the release either returns or never settles, so the pass ends at its deadline; `late-stalled`
 * takes its lease inside that callback, while the pass runs, then never settles; `fatal` ends in a fatal error
 * whose forced exit comes before that callback settles; `process-exit` exits by a bare `process.exit`, past
 * which nothing asynchronous runs. `keepalive-exit` and `keepalive-late-exit` run that never-settling callback in
 * a keep-alive `postmortem.cleanup()`, which leaves the exit-only release to an exit pass after it, and exit by a
 * bare `process.exit` while it runs; the second takes its lease inside the callback, while that pass runs.
 * `keepalive-afterothers-exit` does the same where the callback that never settles is an `afterOthers` one that
 * is not exit-only, so the pass's other callbacks have settled and its `afterOthers` callbacks have started.
 * `keepalive-sigterm` (with `-<ms>`, that long after the keep-alive pass started) and `keepalive-quit` install the
 * process handlers, which arm the kernel's alarm, and exit by SIGTERM or `postmortem.exitAfterCleanup` while that
 * pass runs: the exit pass they reserve keeps the keep-alive pass's deadline.
 */
import { SQL } from "bun";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { FILE, HEADER, ID } from "./sql-lease-commit-gate";

const [table, leaseTable, mode, logDir] = Bun.argv.slice(2);
const dsn = process.env.SQL_LEASE_EXIT_DEADLINE_DSN;
if (!table || !leaseTable || !mode || !logDir || !dsn) throw new Error("UNKNOWN: missing child parameters");
logger.setTransports({ file: logDir, console: false });
const client = new SQL(dsn, { max: 2 });
const store = await SqlSessionStorage.create({ client, table, leaseTable, claims: true });

async function holdLease(): Promise<void> {
	const release = await store.acquireSessionClaim?.(ID, FILE, { waitMs: 500 });
	if (!release) throw new Error("UNKNOWN: no confirmed lease");
	await store.writeText(FILE, HEADER);
	const rows = await client.unsafe(`SELECT holder FROM ${leaseTable}`);
	if (rows.length !== 1) throw new Error("UNKNOWN: no lease row before exit");
	logger.warn("SQL-LEASE-EXIT-DEADLINE log witness");
}

const late = mode === "late-stalled" || mode === "keepalive-late-exit";
const keepAlive = mode.startsWith("keepalive-");
const signalAt = /^keepalive-sigterm(?:-(\d+))?$/.exec(mode);
const started = Promise.withResolvers<void>();
if (!late) await holdLease();
if (mode === "keepalive-afterothers-exit") {
	postmortem.register("sql-lease-exit-deadline-plain", () => undefined);
	postmortem.register(
		"sql-lease-exit-deadline-after-others",
		async () => {
			console.log("SQL-LEASE-EXIT-DEADLINE earlier dispose started");
			started.resolve();
			await Promise.withResolvers<void>().promise;
		},
		{ afterOthers: true },
	);
} else if (mode !== "process-exit") {
	postmortem.register("sql-lease-exit-deadline-dispose", async () => {
		if (late) await holdLease();
		console.log("SQL-LEASE-EXIT-DEADLINE earlier dispose started");
		started.resolve();
		if (mode !== "returns") await Promise.withResolvers<void>().promise;
	});
}
if (signalAt || mode === "keepalive-quit") postmortem.installProcessHandlers();
if (keepAlive) {
	void postmortem.cleanup();
	await started.promise;
}
console.log(`SQL-LEASE-EXIT-DEADLINE exiting ${mode}`);
if (mode === "fatal") await postmortem.fatal(new Error("SQL-LEASE-EXIT-DEADLINE fatal"));
else if (signalAt) {
	const delay = Number(signalAt[1] ?? 0);
	if (delay > 0) await Bun.sleep(delay);
	process.kill(process.pid, "SIGTERM");
	await Bun.sleep(60_000);
} else if (mode === "keepalive-quit") await postmortem.exitAfterCleanup(0);
else if (mode === "process-exit" || keepAlive) process.exit(0);
else await postmortem.exitAfterCleanup(0);
