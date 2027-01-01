import { expect, it } from "bun:test";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

// A canonical session id, as real sessions have (on PostgreSQL the store writes an append's lease fence into its text
// only for such an id), joined from its parts so that the source holds no session id.
const id = ["0196f0d2", "6b1e", "7c4a", "9f3e", "2d5a8b7c6e42"].join("-");
const file = `/sessions/probe/2026-12-29T05-00-00-000Z_${id}.jsonl`;
const header = `${JSON.stringify({ type: "session", id })}\n`;

for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	for (const withheld of [false, true]) {
		it.skipIf(!url)(
			`${adapter}: another store can acquire after releasing a claim with ${withheld ? "a timed-out" : "an immediate"} COMMIT reply`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const committed = Promise.withResolvers<void>();
				const deliver = Promise.withResolvers<void>();
				const delivered = Promise.withResolvers<void>();
				const isClaim = (sql: string) => /INSERT INTO/i.test(sql) && sql.includes(db.leaseTable);
				let observedCommit = false;
				const reply = async () => {
					if (observedCommit) return;
					observedCommit = true;
					committed.resolve();
					if (withheld) await deliver.promise;
					delivered.resolve();
				};
				const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
					options: client.options,
					unsafe: (sql, values) => client.unsafe(sql, values),
					async transaction(work) {
						let claim = false;
						await client.transaction(transaction =>
							work({
								unsafe(sql, values) {
									claim ||= isClaim(sql);
									return transaction.unsafe(sql, values);
								},
							}),
						);
						if (claim) await reply();
					},
					async reserve() {
						const connection = await client.reserve?.();
						if (!connection) throw new Error("UNKNOWN: no reserved connection for the PostgreSQL probe");
						let claim = false;
						const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
							claim ||= isClaim(sql);
							const result = await connection.unsafe(sql, values);
							if (claim && /^COMMIT\b/.test(sql)) await reply();
							return result;
						};
						return { unsafe, release: () => connection.release(), close: () => connection.close() };
					},
				});
				const owner = await db.open({ wrap, poolMax: SESSION_SQL_POOL_MAX });
				const peer = await db.open({ poolMax: SESSION_SQL_POOL_MAX });
				const release = owner.claimSession?.(id, file);
				if (typeof release !== "function") throw new Error("UNKNOWN: optimistic claim was not registered");
				const write = owner.writeText(file, header).then(
					() => "written",
					(error: Error) => `refused: ${error.message}`,
				);
				try {
					const witnessed = await Promise.race([
						committed.promise.then(() => true),
						Bun.sleep(3000).then(() => false),
					]);
					if (!witnessed) throw new Error("UNKNOWN: the claim's COMMIT never completed on the server");
					const before = await db.leases(id);
					if (before.length !== 1)
						throw new Error(`UNKNOWN: the peer did not see the committed lease (${before.length} rows)`);
					const result = await Promise.race([write, Bun.sleep(9000).then(() => "pending")]);
					if (withheld) expect(result).toContain("did not answer within its bound");
					else expect(result).toBe("written");
					// The release is called while the attempt whose reply the bound gave up on is still in flight
					// and may yet commit its row: it answers at once, and the delete of that row runs once the
					// attempt has ended. `drain()` covers that delete, so a store that drained leaves no row of
					// its own behind, and the next store can claim the session.
					release();
					deliver.resolve();
					await delivered.promise;
					await owner.drain().catch(() => undefined);
					const after = await db.leases(id);
					const contender = await peer.acquireSessionClaim?.(id, file, { waitMs: 200 });
					contender?.();
					await peer.drain();
					expect({
						sameLeaseAfterRelease: after.some(row => row.holder === before[0]?.holder),
						peerAcquired: typeof contender === "function",
					}).toEqual({
						sameLeaseAfterRelease: false,
						peerAcquired: true,
					});
				} finally {
					deliver.resolve();
					release();
					await write;
				}
			},
			30_000,
		);
	}
}
