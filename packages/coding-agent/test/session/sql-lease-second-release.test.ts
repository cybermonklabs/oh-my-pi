/**
 * Two releases of one session, at two paths: the claim's ordinary delete at the first path is held, then the
 * store registers and releases the same session at a second path. The second release chains on the first, but it
 * must not take the first path out of what a drain waits for: a drain of the first path still waits for that
 * delete, with the old lease row still in the table. The control holds the same delete with no second release.
 */
import { expect, it } from "bun:test";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { FILE, gateCommit, HEADER, ID, mustObserve } from "./sql-lease-commit-gate";
import { type GatedClient, gatedClient, openLeaseDb, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

const secondPath = `/sessions/other/${ID}.jsonl`;
for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const queued of [false, true]) {
		it.skipIf(!url)(
			`${adapter}: ${queued ? "a release at a second path keeps the first path's release in its drain" : "control: a held ordinary release keeps its own path's drain waiting"}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const claimGate = gateCommit(db.leaseTable);
				const delivered = Promise.withResolvers<void>();
				let deleteGate: GatedClient | undefined;
				const store = await db.open({
					wrap(client) {
						const wrapped = claimGate.wrap(client);
						const observed: SqlSessionStorageClient = {
							...wrapped,
							async reserve() {
								const reservation = await wrapped.reserve?.();
								if (!reservation) throw new Error("UNKNOWN: no reserved claim connection");
								let claim = false;
								return {
									...reservation,
									async unsafe(sql, values) {
										claim ||= /INSERT INTO/i.test(sql) && sql.includes(db.leaseTable);
										const result = await reservation.unsafe(sql, values);
										if (claim && /^COMMIT\b/.test(sql)) delivered.resolve();
										return result;
									},
								};
							},
						};
						deleteGate = gatedClient(observed, new RegExp(`^\\s*DELETE FROM .*${db.leaseTable}`, "i"), "before");
						return deleteGate.client;
					},
				});
				if (!deleteGate) throw new Error("UNKNOWN: no delete gate");
				const release = store.claimSession?.(ID, FILE);
				if (!release) throw new Error("UNKNOWN: no optimistic claim");
				const write = store.writeText(FILE, HEADER).then(
					() => "written",
					(error: Error) => error.message,
				);
				let drain: Promise<void> | undefined;
				try {
					await mustObserve(claimGate.committed.promise, "real COMMIT for the first lease");
					const [row] = await db.leases(ID);
					if (!row) throw new Error("UNKNOWN: lease never committed");
					expect(await write).toContain("did not answer within its bound");
					claimGate.deliver.resolve();
					await mustObserve(delivered.promise, "arrival of the refused claim's reply");
					const turn = Promise.withResolvers<void>();
					setImmediate(turn.resolve);
					await turn.promise;
					await store.drain(FILE).catch(() => undefined);
					deleteGate.close();
					release();
					await mustObserve(deleteGate.paused(), "the stalled ordinary DELETE after the old reply ended");
					if (queued) {
						const giveBack = store.claimSession?.(ID, secondPath);
						if (!giveBack) throw new Error("UNKNOWN: second registration refused");
						giveBack();
					}
					drain = store.drain(FILE);
					const phase = await Promise.race([drain.then(() => "returned"), Bun.sleep(600).then(() => "waiting")]);
					const left = (await db.leases(ID)).map(lease => lease.holder);
					console.log("SECOND-RELEASE", JSON.stringify({ adapter, queued, phase, left: left.length }));
					expect({ left, phase }).toEqual({ left: [row.holder], phase: "waiting" });
				} finally {
					claimGate.deliver.resolve();
					deleteGate.open();
					release();
					await write;
					await drain;
					await store.drain();
				}
				expect(await db.leases(ID)).toEqual([]);
			},
			35_000,
		);
	}
}
