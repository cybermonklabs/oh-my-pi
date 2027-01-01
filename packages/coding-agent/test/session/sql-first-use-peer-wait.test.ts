import { SQL } from "bun";
import { expect, it } from "bun:test";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb } from "./sql-session-lease-fixture";

const url = process.env.OMP_TEST_SQL_POSTGRES_URL;
const id = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e42";
const file = `/sessions/probe/2026-12-29T05-00-00-000Z_${id}.jsonl`;

for (const coldWait of [false, true]) {
	it.skipIf(!url)(
		`the caller gets its wait for a live peer ${coldWait ? "after a cold open longer than that wait" : "with an immediate open"}`,
		async () => {
			await using db = await openLeaseDb("postgres", url ?? "");
			const owner = await db.open({ poolMax: SESSION_SQL_POOL_MAX });
			const releaseOwner = await owner.acquireSessionClaim?.(id, file);
			if (typeof releaseOwner !== "function" || (await db.leases(id)).length !== 1) {
				throw new Error("UNKNOWN: the peer did not acquire the lease first");
			}
			const client = new SQL(url ?? "", { max: 2 });
			const openStarted = Promise.withResolvers<void>();
			const deliver = Promise.withResolvers<void>();
			let matched = false;
			const exec = async (connection: SqlSessionStorageTransaction, sql: string, args?: unknown[]) => {
				const answer = await connection.unsafe(sql, args);
				if (!matched) {
					matched = true;
					openStarted.resolve();
					await deliver.promise;
				}
				return answer;
			};
			const wrapped: SqlSessionStorageClient = {
				options: client.options,
				unsafe: (sql, args) => exec(client, sql, args),
				transaction: work => client.transaction(work),
				async reserve() {
					const connection = await client.reserve();
					return {
						unsafe: (sql, args) => exec(connection, sql, args),
						release: () => connection.release(),
						close: () => connection.close(),
					};
				},
			};
			const opener = SqlSessionStorage.createOnFirstUse(
				{ client: wrapped, table: db.table, leaseTable: db.leaseTable, claims: true },
				(error: unknown) => new Error("open refused", { cause: error }),
			);
			let notices = 0;
			const waitMs = 3000;
			const claim = opener.acquireSessionClaim?.(id, file, {
				waitMs,
				onWait: () => {
					notices++;
					releaseOwner();
				},
			});
			if (!claim) throw new Error("UNKNOWN: the deferred store exposes no acquire operation");
			claim.catch(() => undefined);
			let releaseOpener: (() => void) | null = null;
			try {
				const seen = await Promise.race([openStarted.promise.then(() => true), Bun.sleep(4000).then(() => false)]);
				if (!seen) throw new Error("UNKNOWN: the deferred open did not run a server statement");
				// The point of this case is the ordering of two real waits, so the store and the test share the same clock.
				if (coldWait) await Bun.sleep(waitMs + 250);
				deliver.resolve();
				releaseOpener = await claim;
				expect({ notices, acquired: typeof releaseOpener === "function" }).toEqual({ notices: 1, acquired: true });
			} finally {
				deliver.resolve();
				releaseOwner();
				releaseOpener?.();
				await Promise.allSettled([claim, owner.drain(), opener.drain()]);
				await client.end();
			}
		},
		25_000,
	);
}
