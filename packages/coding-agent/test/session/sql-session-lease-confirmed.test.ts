/**
 * `SqlSessionStorage.sessionClaimConfirmed`: a claim is confirmed only while the database has answered that this store
 * holds its lease and the last heartbeat it answered still proves the claim; a pending, lapsed or released claim is not.
 * A reader answers from stored bytes it read earlier only while its claim is confirmed. Runs against SQLite always and
 * against PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	until,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a claim's validity runs on the store's own clock and heartbeat interval
// timer against the database's answers, which no fake timer reaches.

const ID = "01a1f000-0000-7000-8000-0000000000c1";
/** Short timings: a claim lapses 2.5 s after the send of the last heartbeat the database answered. */
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
}

/** A client whose heartbeat statements can be held before they reach the database ({@link heldHeartbeats}). */
interface HeldHeartbeats {
	readonly client: SqlSessionStorageClient;
	/** Hold every heartbeat from now on. */
	hold(): void;
	/** Resolves once a heartbeat waits. */
	waiting(): Promise<void>;
	/** Let the heartbeats go on. */
	release(): void;
}

/**
 * `client`, whose heartbeat statements wait before they reach the database while held: on PostgreSQL a heartbeat runs
 * in a transaction, on MySQL as statements of their own, so both paths wait.
 */
function heldHeartbeats(client: SqlSessionStorageClient, leaseTable: string): HeldHeartbeats {
	const heartbeat = new RegExp(`^UPDATE (?:"[^"]+"\\.)?${leaseTable} SET heartbeat_at`);
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	const held = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (gate && heartbeat.test(query)) {
				reached.resolve();
				await gate.promise;
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: held(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(held(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, held),
		},
		hold() {
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
		},
		waiting: () => reached.promise,
		release() {
			gate?.resolve();
			gate = undefined;
		},
	};
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage confirmed claims (${adapter})`, () => {
		it("confirms a claim only once its statement answered that it holds the lease, and no longer once released", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			// A row lease's claim statement, held after it ran and before its transaction commits.
			const claimStatement = new RegExp(
				`^(?:INSERT INTO (?:"[^"]+"\\.)?${db.leaseTable} |UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET acquired_at)`,
			);
			let gate: GatedClient | undefined;
			const storage = await db.open({
				lease: SHORT,
				wrap: client => {
					gate = gatedClient(client, claimStatement);
					return gate.client;
				},
			});
			if (!gate) throw new Error("expected a gated client");
			const file = sessionFile(db);
			const confirmed = () => storage.sessionClaimConfirmed!(ID, file);
			gate.close();
			const release = storage.claimSession!(ID, file);
			try {
				expect(release).not.toBeNull();
				// Claimed, and pending until its statement answers.
				expect(confirmed()).toBe(false);
				if (adapter !== "sqlite") {
					// The statement ran; its transaction has not answered: the claim is still pending.
					await gate.paused();
					expect(confirmed()).toBe(false);
				}
			} finally {
				gate.open();
			}
			await until(confirmed, 10_000, { what: "the claim to be confirmed" });
			release?.();
			expect(confirmed()).toBe(false);
		}, 30_000);
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`SqlSessionStorage lapsed claims (${adapter})`, () => {
		it("stops confirming a held claim once no heartbeat is answered for its validity, and confirms it again once one is", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let heartbeats: HeldHeartbeats | undefined;
			const storage = await db.open({
				lease: SHORT,
				wrap: client => {
					heartbeats = heldHeartbeats(client, db.leaseTable);
					return heartbeats.client;
				},
			});
			if (!heartbeats) throw new Error("expected a client whose heartbeats can be held");
			const file = sessionFile(db);
			const confirmed = () => storage.sessionClaimConfirmed!(ID, file);
			const release = await storage.acquireSessionClaim?.(ID, file);
			expect(release).toBeDefined();
			expect(confirmed()).toBe(true);
			heartbeats.hold();
			try {
				await heartbeats.waiting();
				// Past the validity of the last answered heartbeat, the claim is lapsed: neither lost nor confirmed.
				await until(() => !confirmed(), SHORT.expiryMs * 2, { what: "the claim to lapse" });
				expect(storage.sessionClaimLost?.(ID)).toBe(false);
			} finally {
				heartbeats.release();
			}
			await until(confirmed, SHORT.expiryMs * 3, { what: "an answered heartbeat to confirm the claim again" });
			release?.();
		}, 30_000);
	});
}
