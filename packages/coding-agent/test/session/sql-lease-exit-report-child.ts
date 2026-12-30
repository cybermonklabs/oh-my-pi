// The child of sql-lease-exit-report.test.ts: it holds the lease delete and exits through the real
// postmortem cleanup, so the test reads the exit's own log.
import { SQL } from "bun";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { ID, FILE, HEADER, gateCommit, mustObserve } from "./sql-lease-commit-gate";

const [table, leaseTable, mode, logDir] = Bun.argv.slice(2);
const dsn = process.env.FN_DSN;
if (!table || !leaseTable || !mode || !logDir || !dsn) throw new Error("UNKNOWN: missing child parameters");
logger.setTransports({ file: logDir, console: false });
const client = new SQL(dsn, { max: 3 });
const gate = gateCommit(leaseTable);
const gated = gate.wrap(client);
const delivered = Promise.withResolvers<void>();
const neverDelete = Promise.withResolvers<void>().promise;
const owner = await SqlSessionStorage.create({
	table,
	leaseTable,
	claims: true,
	client: {
		...gated,
		async transaction(work) {
			let claim = false;
			const result = await gated.transaction(transaction =>
				work({
					async unsafe(sql, values) {
						claim ||= /INSERT INTO/i.test(sql) && sql.includes(leaseTable);
						if (/DELETE FROM/i.test(sql) && sql.includes(leaseTable)) {
							console.log("HV DELETE held before send");
							await neverDelete;
						}
						return transaction.unsafe(sql, values);
					},
				}),
			);
			if (claim) delivered.resolve();
			return result;
		},
		// The MySQL claim runs on a connection of its own, so the claim's end is read there as well.
		async reserve() {
			const connection = await gated.reserve?.();
			if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
			let claim = false;
			return {
				async unsafe(sql: string, values?: unknown[]) {
					claim ||= /INSERT INTO/i.test(sql) && sql.includes(leaseTable);
					if (/DELETE FROM/i.test(sql) && sql.includes(leaseTable)) {
						console.log("HV DELETE held before send");
						await neverDelete;
					}
					const result = await connection.unsafe(sql, values);
					if (claim && (sql === "COMMIT" || sql === "ROLLBACK")) delivered.resolve();
					return result;
				},
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	},
});
if (!owner.claimSession?.(ID, FILE)) throw new Error("UNKNOWN: no optimistic claim");
const write = owner.writeText(FILE, HEADER).catch((error: Error) => error.message);
await mustObserve(gate.committed.promise, "server COMMIT");
const outcome = await write;
if (typeof outcome !== "string" || !outcome.includes("did not answer within its bound")) {
	throw new Error(`UNKNOWN: initial write did not refuse at the deadline: ${outcome}`);
}
if (mode === "claim reply arrived") {
	gate.deliver.resolve();
	await mustObserve(delivered.promise, "claim driver completion");
	// Complete the rejected claim's deferred bookkeeping before starting exit cleanup.
	const nextTurn = Promise.withResolvers<void>();
	setImmediate(nextTurn.resolve);
	await nextTurn.promise;
	console.log("HV claim callback completed");
}
const rows = await client.unsafe(`SELECT holder FROM ${leaseTable}`);
if (rows.length !== 1) throw new Error("UNKNOWN: there is no live lease before exit");
console.log("HV one row before exit");
logger.warn("HV log file witness", { readerFixture: true });
await postmortem.exitAfterCleanup(0);
