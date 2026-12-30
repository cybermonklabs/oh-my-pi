/**
 * Reader probe (FN, anth): a release whose claim attempt the reply bound gives up on AFTER `release()` was called.
 *
 * MySQL. The claim runs on a connection of its own, and the wrapper holds that COMMIT's reply after the server
 * answered it: the row is committed and the attempt is still in flight, where the store's bound cannot reach it.
 * The bound gives up, the store refuses the write, and the test holds the reply longer than the release's own
 * delete bound before letting the attempt end. The row the attempt committed carries this store's holder token.
 *
 * Legs:
 * - early: `release()` is called while the attempt is in flight and BEFORE the bound gave up (a session closed
 *   during its first write: `SessionManager.close()` releases before it drains).
 * - late (control): `release()` is called after the write was refused, as the builder's change-1 row does.
 * - reclaim: as late, and the same store claims the session again before the attempt ended; its write runs as the
 *   attempt ends. The late delete must not remove the new claim's row.
 *
 * Expected by the owner's rule: once the attempt has ended and `drain()` returned, no row of the released claim
 * remains and a peer acquires; nothing locking is sent behind the held attempt.
 */
import { expect, it, spyOn } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const mysqlUrl = LEASE_BACKENDS.find(({ adapter }) => adapter === "mysql")?.url;
const header = (id: string) => `${JSON.stringify({ type: "session", id })}\n`;

// The reader's third leg ("reclaim") is left out: its write ran inside the window where the claim was already
// given up on, so it failed at once by design and the leg timed what it meant to stage only by luck. The
// re-claim is held by sql-lease-reclaim-gated.test.ts, which gates the delete until the new claim's write landed.
for (const leg of ["early", "late"] as const) {
	it.skipIf(!mysqlUrl)(
		`readanth ${leg}: a claim whose COMMIT lands after the bound gave up leaves no row once drained (mysql)`,
		async () => {
			await using db = await openLeaseDb("mysql", mysqlUrl ?? "");
			const id = `0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e4${leg === "early" ? 1 : leg === "late" ? 2 : 3}`;
			const file = `/sessions/probe/2026-12-29T05-00-00-000Z_${id}.jsonl`;
			const isClaim = (sql: string) => /INSERT INTO/i.test(sql) && sql.includes(db.leaseTable);
			const trappedTx = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const commitLanded = Promise.withResolvers<"committed" | "rolled back">();
			let trapped = false;
			let holding = false;
			let lockedBehind = 0;
			const behindQueries: string[] = [];
			const behind = (sql: string) => {
				if (!holding || !sql.includes(db.leaseTable)) return;
				lockedBehind++;
				behindQueries.push(sql.slice(0, 120));
			};
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
				options: client.options,
				unsafe: (sql, values) => client.unsafe(sql, values),
				end: () => client.end?.() ?? Promise.resolve(),
				transaction(work) {
					return client.transaction(transaction =>
						work({
							unsafe(sql, values) {
								behind(sql);
								return transaction.unsafe(sql, values);
							},
						}),
					);
				},
				async reserve() {
					const connection = await client.reserve?.();
					if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
					let claimTx = false;
					const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
						behind(sql);
						claimTx ||= isClaim(sql);
						const mine = claimTx && /^COMMIT\b/.test(sql) && !trapped;
						if (mine) {
							trapped = true;
							holding = true;
							trappedTx.resolve();
						}
						try {
							const result = await connection.unsafe(sql, values);
							if (mine) {
								// The server answered the COMMIT: the row is there and the attempt is still in flight.
								await gate.promise;
								holding = false;
								commitLanded.resolve("committed");
							}
							return result;
						} catch (error) {
							if (mine) {
								holding = false;
								commitLanded.resolve("rolled back");
							}
							throw error;
						}
					};
					return { unsafe, release: () => connection.release(), close: () => connection.close() };
				},
			});
			const owner = await db.open({ wrap, lease: STILL });
			const peer = await db.open({ lease: STILL });
			const warn = spyOn(logger, "warn");
			const t0 = performance.now();
			const at = () => Math.round(performance.now() - t0);
			const marks: Record<string, number | string> = {};
			const release = owner.claimSession?.(id, file);
			if (typeof release !== "function") throw new Error("UNKNOWN: optimistic claim was not registered");
			let released = false;
			const releaseOnce = () => {
				if (released) return;
				released = true;
				release();
			};
			const write = owner.writeText(file, header(id)).then(
				() => "written",
				(error: Error) => `refused: ${error.message}`,
			);
			try {
				const reached = await Promise.race([trappedTx.promise.then(() => true), Bun.sleep(4000).then(() => false)]);
				if (!reached) throw new Error("UNKNOWN: the claim's transaction never ran its INSERT");
				marks.trapped = at();
				if (leg === "early") {
					releaseOnce();
					marks.release = at();
				}
				const result = await Promise.race([write, Bun.sleep(9000).then(() => "pending")]);
				marks.writeSettled = at();
				marks.write = result;
				if (!result.includes("did not answer within its bound"))
					throw new Error(`UNKNOWN: the write was not refused by the claim's bound (${result})`);
				if (leg !== "early") {
					releaseOnce();
					marks.release = at();
				}
				// Longer than the release's own delete bound (LEASE_RELEASE_BOUND_MS + grace = 3 s): the COMMIT is
				// slow on the server, with its row lock held.
				await Bun.sleep(3500);
				marks.lockedBehindWhileHeld = lockedBehind;
				gate.resolve();
				const landed = await Promise.race([commitLanded.promise, Bun.sleep(5000).then(() => "pending" as const)]);
				marks.commit = landed;
				marks.commitAt = at();
				if (landed !== "committed")
					throw new Error(`UNKNOWN: the held attempt's COMMIT did not land on the server (${landed})`);
				const drained = await Promise.race([
					owner.drain().then(
						() => "drained",
						() => "drain rejected",
					),
					Bun.sleep(15_000).then(() => "pending"),
				]);
				marks.drain = drained;
				marks.drainAt = at();
				const after = await db.leases(id);
				const contender = await peer.acquireSessionClaim?.(id, file, { waitMs: 200 }).catch(() => null);
				if (typeof contender === "function") contender();
				await peer.drain();
				const warns = warn.mock.calls
					.map(([message]) => String(message))
					.filter(message => message.includes("lease"));
				console.info(
					`READANTH ${leg} ${JSON.stringify({ ...marks, rowsAfterDrain: after.length, warns, behindQueries })}`,
				);
				const expected: Record<string, unknown> = {
					rowsAfterDrain: 0,
					peerAcquired: true,
					lockedBehindWhileHeld: 0,
				};
				const received: Record<string, unknown> = {
					rowsAfterDrain: after.length,
					peerAcquired: typeof contender === "function",
					lockedBehindWhileHeld: marks.lockedBehindWhileHeld,
				};
				expect(received).toEqual(expected);
			} finally {
				gate.resolve();
				releaseOnce();
				warn.mockRestore();
				await write;
				await owner.drain().catch(() => undefined);
			}
		},
		60_000,
	);
}
