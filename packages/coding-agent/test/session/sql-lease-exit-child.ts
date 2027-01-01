import { SQL } from "bun";
import { postmortem } from "@oh-my-pi/pi-utils";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { ID, FILE, HEADER, gateCommit, mustObserve } from "./sql-lease-commit-gate";

const [table, leaseTable, mode] = Bun.argv.slice(2);
if (!table || !leaseTable || !process.env.FN_DSN) throw new Error("UNKNOWN: missing child database parameters");
const client = new SQL(process.env.FN_DSN, { max: 2 });
const gate = gateCommit(leaseTable, mode === "detached");
const owner = await SqlSessionStorage.create({ client: gate.wrap(client), table, leaseTable, claims: true });
const giveUp = owner.claimSession?.(ID, FILE);
if (!giveUp) throw new Error("UNKNOWN: no optimistic claim was registered");
const write = owner.writeText(FILE, HEADER).then(
	() => "written",
	(err: Error) => err.message,
);
await mustObserve(gate.committed.promise, "child's server COMMIT");
const outcome = await write;
const rows = await client.unsafe(`SELECT holder FROM ${leaseTable}`);
if (rows.length !== 1) throw new Error("UNKNOWN: before exit the child could not see its committed lease");
if (mode === "detached") {
	if (!outcome.includes("did not answer within its bound"))
		throw new Error(`UNKNOWN: unexpected write outcome: ${outcome}`);
	giveUp();
	// Let the ordinary release settle while the transaction's reply remains withheld. The delayed reply
	// then arrives inside the exit cleanup budget, but after a process with no hook would already exit.
	await Bun.sleep(250);
	void Bun.sleep(500).then(() => gate.deliver.resolve());
} else if (outcome !== "written") {
	throw new Error(`UNKNOWN: untreated claim failed: ${outcome}`);
}
console.log("one row before exit");
await postmortem.exitAfterCleanup(0);
