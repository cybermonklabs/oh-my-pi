import { expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { ROW_LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";
import { ID, FILE, HEADER, gateCommit, mustObserve } from "./sql-lease-commit-gate";

// Each row prints the phase it enters, so a run that ends at the budget names the phase it was in: the
// fixture's own DDL and disposal, the store's first-use open, or the product waits of the claim and drain.
// MySQL rows get a longer budget than the other adapters: their measured slowest phase is the claim's own
// bound (LEASE_CLAIM_LOCK_BOUND_MS 5 s plus the reply grace 1 s), and a whole row that normally takes
// 6.4-9.2 s has been seen at 17.4 s on a loaded sidecar, which the old 20 s budget could not hold.
const MYSQL_BUDGET_MS = 45_000;
const OTHER_BUDGET_MS = 20_000;

function phases(label: string): (name: string) => void {
	const startedAt = performance.now();
	let last = startedAt;
	return (name: string) => {
		const now = performance.now();
		console.info(`PHASE ${label} ${name} at ${Math.round(now - startedAt)}ms, previous ${Math.round(now - last)}ms`);
		last = now;
	};
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const order of ["release before timeout", "drain immediately after release", "same-store re-claim"] as const) {
		it.skipIf(!url)(
			`${adapter}: ${order}`,
			async () => {
				const phase = phases(`${adapter} ${order}`);
				phase("open database");
				await using db = await openLeaseDb(adapter, url ?? "");
				phase("open store");
				const gate = gateCommit(db.leaseTable);
				const owner = await db.open({ wrap: gate.wrap });
				phase("claim and write");
				const release = owner.claimSession?.(ID, FILE);
				if (!release) throw new Error("UNKNOWN: no optimistic claim was registered");
				const write = owner.writeText(FILE, HEADER).then(
					() => "written",
					(err: Error) => err.message,
				);
				let again: (() => void) | undefined;
				try {
					await mustObserve(gate.committed.promise, "server COMMIT");
					const rows = await db.leases(ID);
					if (rows.length !== 1) throw new Error("UNKNOWN: the peer did not see the committed lease");
					if (order === "release before timeout") release();
					expect(await write).toContain("did not answer within its bound");
					if (order !== "release before timeout") release();
					if (order === "same-store re-claim") {
						again = owner.claimSession?.(ID, FILE) ?? undefined;
						if (!again) throw new Error("UNKNOWN: same store did not register the re-claim");
					}
					phase("drain");
					const drained = owner.drain().catch(() => undefined);
					const early = await Promise.race([
						gate.deleting.promise.then(() => "delete sent before reply"),
						drained.then(() => "drain returned before reply"),
						Bun.sleep(350).then(() => "waiting for reply"),
					]);
					gate.deliver.resolve();
					await drained;
					phase("read back");
					const after = await db.leases(ID);
					expect({ early, holders: after.map(row => row.holder) }).toEqual({
						early: "waiting for reply",
						holders: order === "same-store re-claim" ? [rows[0]?.holder] : [],
					});
					if (again) await owner.writeText(FILE, HEADER);
				} finally {
					phase("teardown");
					gate.deliver.resolve();
					again?.();
					release();
					await write;
					phase("disposal");
				}
			},
			adapter === "mysql" ? MYSQL_BUDGET_MS : OTHER_BUDGET_MS,
		);
	}
}

const mysql = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
it.skipIf(!mysql?.url)(
	"mysql: a release leaves no lease when COMMIT is still pending on the transaction",
	async () => {
		const phase = phases("mysql pending COMMIT");
		phase("open database");
		await using db = await openLeaseDb("mysql", mysql?.url ?? "");
		const staged = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		const committed = Promise.withResolvers<"committed" | "refused">();
		const isClaim = (sql: string) => /INSERT INTO/i.test(sql) && sql.includes(db.leaseTable);
		// The claim runs on a connection of its own: its COMMIT is held here before it is sent, so the row it
		// wrote stays uncommitted with its lock held. The bound closes that connection, so the held COMMIT is
		// refused by a connection the server has already ended.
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
		phase("open store");
		const owner = await db.open({ wrap });
		phase("claim and write");
		const release = owner.claimSession?.(ID, FILE);
		if (!release) throw new Error("UNKNOWN: no optimistic claim was registered");
		const write = owner.writeText(FILE, HEADER).then(
			() => "written",
			(err: Error) => err.message,
		);
		try {
			await mustObserve(staged.promise, "lease INSERT before COMMIT");
			if ((await db.leases(ID)).length !== 0) throw new Error("UNKNOWN: lease was visible before COMMIT");
			expect(await write).toContain("did not answer within its bound");
			release();
			phase("drain");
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
			// The delete the drain left behind runs once the attempt it waits for has ended.
			const until = performance.now() + 5_000;
			while ((await db.leases(ID)).length > 0 && performance.now() < until) await Bun.sleep(100);
			phase("read back");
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
			phase("teardown");
			commit.resolve();
			release();
			await write;
			phase("disposal");
		}
	},
	MYSQL_BUDGET_MS,
);
