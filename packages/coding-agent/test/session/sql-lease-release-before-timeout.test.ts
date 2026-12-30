import { expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { ROW_LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";
import { ID, FILE, HEADER, mustObserve } from "./sql-lease-commit-gate";

const mysql = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
// The MySQL claim runs on a connection of its own, and this wrapper holds its COMMIT before it is sent: the
// row the claim wrote is uncommitted and its lock is held, where the store's bound cannot reach it. The bound
// closes that connection, so the server ends the transaction and the held COMMIT is refused. Either way the
// release leaves no lease and a peer acquires.
it.skipIf(!mysql?.url)(
	"mysql: a release requested before timeout leaves no lease when COMMIT is still pending",
	async () => {
		await using db = await openLeaseDb("mysql", mysql?.url ?? "");
		const staged = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		const committed = Promise.withResolvers<"committed" | "refused">();
		const isClaim = (sql: string) => /INSERT INTO/i.test(sql) && sql.includes(db.leaseTable);
		const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			...client,
			unsafe: (sql, values) => client.unsafe(sql, values),
			async reserve() {
				const connection = await client.reserve?.();
				if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
				let claim = false;
				const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
					claim ||= isClaim(sql);
					if (!(claim && /^COMMIT\b/.test(sql))) return connection.unsafe(sql, values);
					staged.resolve();
					await commit.promise;
					try {
						const result = await connection.unsafe(sql, values);
						committed.resolve("committed");
						return result;
					} catch (error) {
						committed.resolve("refused");
						throw error;
					}
				};
				return { unsafe, release: () => connection.release(), close: () => connection.close() };
			},
		});
		const owner = await db.open({ wrap });
		const release = owner.claimSession?.(ID, FILE);
		if (!release) throw new Error("UNKNOWN: no optimistic claim was registered");
		const write = owner.writeText(FILE, HEADER).then(
			() => "written",
			(err: Error) => err.message,
		);
		try {
			await mustObserve(staged.promise, "lease INSERT before COMMIT");
			if ((await db.leases(ID)).length !== 0) throw new Error("UNKNOWN: lease was visible before COMMIT");
			release();
			expect(await write).toContain("did not answer within its bound");
			const startedAt = performance.now();
			const drained = owner.drain().catch(() => undefined);
			// The drain waits for the delete that waits for the attempt, and stops at the release bound of 2.25 s.
			const returnedBeforeCommit = await Promise.race([
				drained.then(() => true),
				Bun.sleep(3_000).then(() => false),
			]);
			const drainMs = performance.now() - startedAt;
			commit.resolve();
			const landed = await Promise.race([committed.promise, Bun.sleep(5_000).then(() => "pending" as const)]);
			await drained;
			// Whatever the server did with the held transaction, no row of the released claim may remain.
			const until = performance.now() + 5_000;
			while ((await db.leases(ID)).length > 0 && performance.now() < until) await Bun.sleep(100);
			const after = await db.leases(ID);
			const peer = await db.open();
			const acquired = await peer.acquireSessionClaim?.(ID, FILE, { waitMs: 200 }).catch(() => null);
			acquired?.();
			expect({
				returnedBeforeCommit,
				waitedUnderItsBound: drainMs >= 2_000 && drainMs < 3_000,
				commit: landed,
				rows: after.length,
				peerAcquired: typeof acquired === "function",
			}).toEqual({
				returnedBeforeCommit: true,
				waitedUnderItsBound: true,
				commit: "refused",
				rows: 0,
				peerAcquired: true,
			});
		} finally {
			commit.resolve();
			release();
			await write;
		}
	},
	20_000,
);
