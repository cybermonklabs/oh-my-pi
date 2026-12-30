/**
 * Child of `sql-lease-exit-deadline.test.ts`: a MySQL store holds one lease row, and the process exits before the
 * store's exit release starts. `returns` (the control) and `stalled` exit cleanly after a cleanup callback that
 * runs before the release either returns or never settles, so the pass ends at its deadline; `late-stalled`
 * takes its lease inside that callback, while the pass runs, then never settles; `fatal` ends in a fatal error
 * whose forced exit comes before that callback settles; `process-exit` exits by a bare `process.exit`, past
 * which nothing asynchronous runs.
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

if (mode !== "late-stalled") await holdLease();
if (mode !== "process-exit") {
	postmortem.register("sql-lease-exit-deadline-dispose", async () => {
		if (mode === "late-stalled") await holdLease();
		console.log("SQL-LEASE-EXIT-DEADLINE earlier dispose started");
		if (mode !== "returns") await Promise.withResolvers<void>().promise;
	});
}
console.log(`SQL-LEASE-EXIT-DEADLINE exiting ${mode}`);
if (mode === "fatal") await postmortem.fatal(new Error("SQL-LEASE-EXIT-DEADLINE fatal"));
else if (mode === "process-exit") process.exit(0);
else await postmortem.exitAfterCleanup(0);
