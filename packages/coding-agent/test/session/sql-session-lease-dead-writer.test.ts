/**
 * On PostgreSQL a process that dies between the round trips of an append can leave its write open
 * on the server. The fence's share lock then stops every claim, however stale the dead holder's
 * heartbeat. The idle timeout frees that lock so a restarted process can claim the session within
 * its open's wait. A live holder keeps the session even if its own stalled append times out.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import {
	cliDatabase,
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a lease expires on the database clock and the server ends an
// idle transaction on its own timer, which no fake timer reaches.

const ID = "01a1f000-0000-7000-8000-000000000d01";
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };
/** An open's wait under {@link SHORT}, as `SESSION_OPEN_CLAIM_WAIT_MS` is one expiry and 5 s. */
const OPEN_WAIT_MS = SHORT.expiryMs + 5000;
const GONE = "the holder's process is gone";

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-12-20T13-09-46-000Z_${ID}.jsonl`);
}

/** The append combines the opening and held-writer fence in its first round trip. */
function appendFence(db: LeaseDb): RegExp {
	return new RegExp(`^BEGIN .*FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = .* FOR SHARE`);
}

async function append(holder: SqlSessionStorage, file: string, id: string): Promise<void> {
	const writer = holder.openWriter(file);
	try {
		await writer.append(
			`${JSON.stringify({ type: "message", id, parentId: "m1", timestamp: "2026-11-17T00:00:09.000Z", message: userTurn(id) })}\n`,
		);
	} finally {
		await writer.close().catch(() => undefined);
	}
}

async function waitForFence(fenced: Promise<void>, written: Promise<unknown>): Promise<void> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error("the append did not reach its fence")), 5000);
	try {
		await Promise.race([
			fenced,
			written.then(result => {
				throw new Error("the append completed before reaching its fence", { cause: result });
			}),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** A client whose process dies part-way through a write (see {@link dyingClient}). */
interface DyingClient {
	readonly client: SqlSessionStorageClient;
	/** Resolves once the process died: the fence's answer arrived, and nothing more leaves it. */
	readonly died: Promise<void>;
	/** End every wait with an error, and fail every later call at once, so the test can close the store. */
	bury(): void;
}

/**
 * `client`, whose process dies once a statement that `fence` matches has been answered: every later
 * statement, reservation and transaction of it waits forever, its connections stay open, and nothing more
 * reaches the database, as when a VM is killed between a write's round trips.
 */
function dyingClient(client: SqlSessionStorageClient, fence: RegExp): DyingClient {
	let dead = false;
	let buried = false;
	const died = Promise.withResolvers<void>();
	const graves: Array<(error: Error) => void> = [];
	const hang = <T>(): Promise<T> => {
		if (buried) return Promise.reject(new Error(GONE));
		const grave = Promise.withResolvers<T>();
		graves.push(grave.reject);
		return grave.promise;
	};
	const dying = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (dead) return hang();
			const result = await executor.unsafe(query, values);
			if (fence.test(query)) {
				dead = true;
				died.resolve();
			}
			return result;
		},
	});
	const { reserve } = reserveWrapped(client, dying);
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => (dead ? hang() : client.unsafe(query, values)),
			transaction: callback => (dead ? hang() : client.transaction(transaction => callback(dying(transaction)))),
			end: () => client.end?.() ?? Promise.resolve(),
			...(reserve ? { reserve: () => (dead ? hang() : reserve()) } : {}),
		},
		died: died.promise,
		bury() {
			buried = true;
			for (const reject of graves.splice(0)) reject(new Error(GONE));
		},
	};
}

for (const { adapter, url } of ROW_LEASE_BACKENDS.filter(backend => backend.adapter === "postgres")) {
	describe.skipIf(!url)(`SqlSessionStorage claim after its holder died inside a write (${adapter})`, () => {
		it("lets the restarted process take the session within its open's wait", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const fence = appendFence(db);
			let dying: DyingClient | undefined;
			const holder = await db.open({
				lease: SHORT,
				wrap: client => {
					dying = dyingClient(client, fence);
					return dying.client;
				},
			});
			if (!dying) throw new Error("the holder's client was not wrapped");
			let written: Promise<unknown> | undefined;
			try {
				const file = sessionFile(db);
				expect(typeof (await holder.acquireSessionClaim?.(ID, file))).toBe("function");
				await holder.writeText(file, transcript(ID, "seed for the append"));
				const restarted = await db.open({ lease: SHORT, load: false });
				// Reproduce a stale lease and an idle transaction at the same instant. Waiting for
				// natural expiry would let the fixed server drop the lock before this probe.
				await db.ageLease(ID, SHORT.expiryMs + 1);
				written = append(holder, file, "lost append").catch((err: unknown) => err);
				await waitForFence(dying.died, written);
				const [before] = await db.leases(ID);
				expect(before?.ageMs).toBeGreaterThan(SHORT.expiryMs);
				await expect(
					db.sql(`SELECT holder FROM ${db.leaseTable} WHERE session_id = @1 FOR UPDATE NOWAIT`, [ID]),
				).rejects.toMatchObject({ errno: "55P03" });

				const started = performance.now();
				const taken = await restarted.acquireSessionClaim?.(ID, file, { waitMs: OPEN_WAIT_MS });
				const elapsedMs = performance.now() - started;
				const [after] = await db.leases(ID);
				expect({
					taken: typeof taken,
					withinWait: elapsedMs < OPEN_WAIT_MS,
					rowNamesTheRestartedHolder: after !== undefined && after.holder !== before?.holder,
				}).toEqual({ taken: "function", withinWait: true, rowNamesTheRestartedHolder: true });
				taken?.();
			} finally {
				dying.bury();
				await written;
			}
		}, 60_000);

		it("still makes the restarted process wait, and refuses it, while a live holder keeps the session", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const holder = await db.open({ lease: SHORT });
			const file = sessionFile(db);
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(typeof release).toBe("function");
			await holder.writeText(file, transcript(ID, "a live holder"));
			await holder.drain();
			const [before] = await db.leases(ID);

			const restarted = await db.open({ lease: SHORT });
			let waited = false;
			const started = performance.now();
			const taken = await restarted.acquireSessionClaim?.(ID, file, {
				waitMs: OPEN_WAIT_MS,
				onWait: () => {
					waited = true;
				},
			});
			const elapsedMs = performance.now() - started;
			const [after] = await db.leases(ID);
			expect({
				taken: taken ?? null,
				waited,
				waitedItsWholeWait: elapsedMs >= OPEN_WAIT_MS - 1000,
				holderKept: after?.holder === before?.holder && (after?.ageMs ?? Number.POSITIVE_INFINITY) < SHORT.expiryMs,
			}).toEqual({ taken: null, waited: true, waitedItsWholeWait: true, holderKept: true });
			release?.();
		}, 60_000);

		it("keeps a live holder's lease when the server ends its stalled append", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const lease = { expiryMs: 6000, heartbeatMs: 1000 };
			const fence = appendFence(db);
			let gate: GatedClient | undefined;
			const holder = await db.open({
				lease,
				wrap: client => {
					gate = gatedClient(client, fence);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the holder's client was not wrapped");
			const claimant = await db.open({ lease, load: false });
			const file = sessionFile(db);
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(typeof release).toBe("function");
			await holder.writeText(file, transcript(ID, "seed for the stalled append"));
			const [before] = await db.leases(ID);
			gate.close();
			const written = append(holder, file, "stalled append").then(
				() => null,
				(err: unknown) => err,
			);
			try {
				await waitForFence(gate.paused(), written);
				const taken = claimant.acquireSessionClaim?.(ID, file, { waitMs: 8000 });
				await Bun.sleep(6000);
				gate.open();
				const outcome = await written;
				const claim = await taken;
				claim?.();
				const [after] = await db.leases(ID);
				expect({
					claim,
					writeFailed: outcome instanceof Error,
					holderKept: after?.holder === before?.holder && (after?.ageMs ?? Infinity) < lease.expiryMs,
				}).toEqual({ claim: null, writeFailed: true, holderKept: true });
				await append(holder, file, "later append");
				const row = await db.row(file);
				expect(row?.content).toContain('"id":"later append"');
				expect(row?.content).not.toContain('"id":"stalled append"');
			} finally {
				gate.open();
				await written;
				release?.();
			}
		}, 60_000);

		// The two connections must reach backends that keep their own login defaults.
		it.skipIf(POSTGRES_TRANSACTION_POOLER)(
			"keeps the shorter default of the backend that runs the append",
			async () => {
				await using database = await cliDatabase(adapter, url ?? "");
				const name = new URL(database.dsn).pathname.slice(1);
				await database.sql.unsafe(
					`ALTER ROLE CURRENT_USER IN DATABASE ${name} SET idle_in_transaction_session_timeout = 0`,
				);
				await using newer = new SQL(database.dsn);
				await using db = await openLeaseDb(adapter, database.dsn);
				const fence = appendFence(db);
				const limits: Array<{ setting: string; reset_val: string } | undefined> = [];
				let useNewer = false;
				const holder = await db.open({
					wrap: client => {
						const observe = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
							async unsafe(query, values) {
								const answer = await connection.unsafe(query, values);
								if (fence.test(query)) {
									const [setting] = (await connection.unsafe(
										"SELECT setting, reset_val FROM pg_catalog.pg_settings WHERE name = 'idle_in_transaction_session_timeout'",
									)) as Array<{ setting: string; reset_val: string }>;
									limits.push(setting);
								}
								return answer;
							},
						});
						const { reserve: old } = reserveWrapped(client, observe);
						const { reserve: fresh } = reserveWrapped(newer, observe);
						if (!old || !fresh) throw new Error("PostgreSQL test clients must support reserve()");
						return {
							options: client.options,
							unsafe: (query, values) => client.unsafe(query, values),
							transaction: callback => client.transaction(callback),
							reserve: () => (useNewer ? fresh() : old()),
						};
					},
				});
				const file = sessionFile(db);
				const release = await holder.acquireSessionClaim?.(ID, file);
				expect(typeof release).toBe("function");
				await holder.writeText(file, transcript(ID, "seed for two backends"));
				await database.sql.unsafe(
					`ALTER ROLE CURRENT_USER IN DATABASE ${name} SET idle_in_transaction_session_timeout = '700ms'`,
				);
				await append(holder, file, "original default");
				useNewer = true;
				await append(holder, file, "shorter default");
				release?.();
				await holder.drain();
				expect(limits).toEqual([
					{ setting: "10000", reset_val: "0" },
					{ setting: "700", reset_val: "700" },
				]);
			},
			60_000,
		);
	});
}
