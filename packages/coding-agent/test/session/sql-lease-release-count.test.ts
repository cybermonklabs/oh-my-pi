/**
 * A claim whose `COMMIT` reply the bound gave up on leaves a row the release deletes once the attempt ended: one
 * `DELETE` for that acquisition's holder, whether the same release callback runs twice or the session is
 * claimed again (on the same acquisition, before its release ran) and released again.
 */
import { expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { FILE, gateCommit, HEADER, ID, mustObserve } from "./sql-lease-commit-gate";
import { openLeaseDb, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const again of [false, true]) {
		it.skipIf(!url)(
			`${adapter}: ${again ? "a claim made again before its release ran" : "a release callback run twice"} sends one late delete`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const gate = gateCommit(db.leaseTable);
				const deletes: unknown[][] = [];
				const storage = await db.open({
					wrap(client) {
						const gated = gate.wrap(client);
						const track =
							(executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction["unsafe"] =>
							(sql, params) => {
								if (/^\s*DELETE FROM/i.test(sql) && sql.includes(db.leaseTable)) deletes.push(params ?? []);
								return executor.unsafe(sql, params);
							};
						const observed: SqlSessionStorageClient = {
							...gated,
							unsafe: track(gated),
							transaction: work => gated.transaction(transaction => work({ unsafe: track(transaction) })),
							async reserve() {
								const connection = await gated.reserve?.();
								if (!connection) throw new Error("UNKNOWN: no reserved connection");
								return { ...connection, unsafe: track(connection) };
							},
						};
						return observed;
					},
				});
				const release = storage.claimSession?.(ID, FILE);
				if (!release) throw new Error("UNKNOWN: the claim did not register");
				const write = storage.writeText(FILE, HEADER).then(
					() => "written",
					(error: Error) => error.message,
				);
				try {
					await mustObserve(gate.committed.promise, "a committed claim whose reply is held");
					const [held] = await db.leases(ID);
					if (!held) throw new Error("UNKNOWN: no lease row in the database");
					expect(await write).toContain("did not answer within its bound");
					release();
					if (again) {
						const second = storage.claimSession?.(ID, FILE);
						if (!second) throw new Error("UNKNOWN: the claim could not register again in the same turn");
						second();
					} else release();
					gate.deliver.resolve();
					await storage.drain().catch(() => undefined);
					const sent = deletes.filter(params => params.includes(held.holder)).length;
					const left = (await db.leases(ID)).length;
					console.log("RELEASE-COUNT", JSON.stringify({ adapter, again, sent, left }));
					expect({ sent, left }).toEqual({ sent: 1, left: 0 });
				} finally {
					gate.deliver.resolve();
					release();
					await write;
					await storage.drain().catch(() => undefined);
				}
			},
			25_000,
		);
	}
}
