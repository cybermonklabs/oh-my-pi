/**
 * The second process of `close-gives-up-keeps-claim.test.ts`: one store of its own on the test's database tries to
 * claim one session once, prints `{ pid, held }` as one JSON line, lets a claim it took go and exits. argv[2] is a
 * JSON `{ dsn, table, leaseTable, sessionId, file }`. A process of its own, so a SQLite claim, an OS lock the test
 * process holds, can refuse it. It loads the store alone, so it runs where the CLI's modules do not load.
 */
import { SQL } from "bun";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";

const { dsn, table, leaseTable, sessionId, file } = JSON.parse(process.argv[2] ?? "{}") as {
	dsn: string;
	table: string;
	leaseTable: string;
	sessionId: string;
	file: string;
};
const client = new SQL(dsn);
try {
	const storage = await SqlSessionStorage.create({ client, table, leaseTable, claims: true });
	const release = await storage.acquireSessionClaim?.(sessionId, file);
	process.stdout.write(`${JSON.stringify({ pid: process.pid, held: typeof release === "function" })}\n`);
	release?.();
	await storage.drain();
} finally {
	await client.end();
}
