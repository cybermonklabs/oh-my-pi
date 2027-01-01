/**
 * A claim that is a store's first use (`SqlSessionStorage.createOnFirstUse`) waits for the store's open, which
 * makes the tables. That open is the store's start-up, not a lock wait behind another holder, so it runs outside
 * the claim's bound (its lock bound and the reply's grace, see LeaseReplyBound). On a loaded server the
 * CREATE TABLE statements alone can take longer than that bound: a trace of the first-use claim row on MySQL
 * spent 897 of its 910 ms in the open, most of it in CREATE TABLE, and the same row failed once after 8.2 s with
 * the claim given up as a store outage; at b191ef39 its open's CREATE TABLE statements took 16.8 s once, and the
 * claim failed the same way. Here the first statement that makes a table answers 7 s late, as on such a server, so
 * the open outlasts the bound; the claim must still be held once the store is open.
 */
import { SQL } from "bun";
import { describe, expect, it, vi } from "bun:test";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, toError } from "@oh-my-pi/pi-utils";

// A canonical session id, as real sessions have (on PostgreSQL the store writes an append's lease fence into its text
// only for such an id), joined from its parts so that the source holds no session id.
const ID = ["0196f0d2", "6b1e", "7c4a", "9f3e", "2d5a8b7c6e42"].join("-");
const FILE = `/sessions/p/2026-12-29T05-00-00-000Z_${ID}.jsonl`;
/** The claim's lock bound and the reply's grace (LEASE_CLAIM_LOCK_BOUND_MS + LEASE_REPLY_GRACE_MS). */
const CLAIM_BOUND_MS = 6_000;
/** How late the first statement that makes a table answers: past the claim's bound on its own. */
const SLOW_CREATE_MS = 7_000;

const SERVERS: Array<{ adapter: "postgres" | "mysql"; url: string | undefined }> = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

for (const { adapter, url } of SERVERS) {
	describe.skipIf(!url)(`a claim that is a store's first use (${adapter})`, () => {
		it("is held once the store is open, when the open's schema statements outlast the claim's bound", async () => {
			const table = `omp_fc_${process.pid}_${Date.now().toString(36)}`;
			const client = new SQL(url ?? "", { max: 2 });
			const creates = { count: 0, lastEnd: 0 };
			const exec = async (executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) => {
				const result = await executor.unsafe(query, values);
				// On PostgreSQL only two statements began with CREATE TABLE, too few to outlast the bound at 1 s each.
				if (/CREATE TABLE/i.test(query)) {
					// The server's answer, held as a loaded server's disk holds it: the first one only.
					if (creates.count++ === 0) await Bun.sleep(SLOW_CREATE_MS);
					creates.lastEnd = performance.now();
				}
				return result;
			};
			const slow: SqlSessionStorageClient = {
				options: client.options,
				unsafe: (query, values) => exec(client, query, values),
				transaction: work =>
					client.transaction(transaction => work({ unsafe: (query, values) => exec(transaction, query, values) })),
				async reserve() {
					const connection = await client.reserve();
					return {
						unsafe: (query: string, values?: unknown[]) => exec(connection, query, values),
						release: () => connection.release(),
						close: () => connection.close(),
					};
				},
			};
			const debug = vi.spyOn(logger, "debug");
			const storage = SqlSessionStorage.createOnFirstUse(
				{ client: slow, table, leaseTable: `${table}_leases`, claims: true },
				toError,
			);
			try {
				const started = performance.now();
				const release = storage.claimSession?.(ID, FILE);
				expect(release).toBeTypeOf("function");
				// The write waits for the claim, so it ends once the claim settled.
				await storage.writeText(FILE, `${JSON.stringify({ type: "session", id: ID })}\n`);
				await storage.drain();
				const openMs = creates.lastEnd - started;
				console.info(JSON.stringify({ creates: creates.count, openMs: Math.round(openMs) }));
				if (openMs < CLAIM_BOUND_MS + 500) {
					throw new Error(`UNKNOWN: the open took ${Math.round(openMs)} ms, within the claim's bound`);
				}
				const refused = debug.mock.calls
					.filter(([message]) => message === "SqlSessionStorage could not claim a session")
					.map(([, context]) => context);
				expect({ refused, holder: await storage.sessionClaimHolder?.(ID) }).toEqual({
					refused: [],
					holder: expect.objectContaining({ pid: process.pid }),
				});
				release?.();
			} finally {
				debug.mockRestore();
				await storage.releaseHeldClaims?.();
				await storage.drain().catch(() => undefined);
				// The table names are this file's own identifiers, never input.
				const made = (await client.unsafe(
					adapter === "postgres"
						? `SELECT tablename FROM pg_tables WHERE tablename LIKE '${table}%'`
						: `SELECT table_name AS tablename FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE '${table}%'`,
				)) as Array<{ tablename: string }>;
				for (const { tablename } of made) {
					await client.unsafe(
						adapter === "postgres"
							? `DROP TABLE IF EXISTS "${tablename}" CASCADE`
							: `DROP TABLE IF EXISTS \`${tablename}\``,
					);
				}
				await client.end();
			}
		}, 60_000);
	});
}
