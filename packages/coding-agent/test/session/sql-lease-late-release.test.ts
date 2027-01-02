/**
 * A release whose delete reaches the server after the release stopped waiting for it must not remove the lease of
 * the store's newer claim of the same session. The release's first statement on the lease row (PostgreSQL's DELETE;
 * MySQL's and MariaDB's locking read before it) is held before it is sent, as a slow network holds it; the release
 * stops waiting after its bound; the same store claims the session again; then the old statement goes on. The row
 * names the store's token in both claims, so a delete keyed by session and holder alone takes the new claim's row.
 * The control lets the old release end before the store claims again.
 */
import { expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { FILE, ID, mustObserve } from "./sql-lease-commit-gate";
import { openLeaseDb, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

/** Whether `sql` is a release's first statement on the lease row: its DELETE, or the locking read before it. */
function releaseStatement(sql: string, leaseTable: string): boolean {
	if (!sql.includes(leaseTable) || !/\bholder = /.test(sql) || /\bholder <> /.test(sql)) return false;
	return /^\s*DELETE FROM\b/i.test(sql) || (/^\s*SELECT holder FROM\b/i.test(sql) && /FOR UPDATE NOWAIT/i.test(sql));
}

/** A client that holds the first release statement sent once armed, and tells when that statement's transaction ends. */
interface ReleaseGate {
	client: SqlSessionStorageClient;
	/** Hold the next release statement before it is sent. */
	arm(): void;
	/** The held statement reached the client. */
	reached: Promise<void>;
	/** Let the held statement go. */
	go(): void;
	/** The held statement's transaction ended. */
	ended: Promise<void>;
}

function releaseGate(client: SqlSessionStorageClient, leaseTable: string): ReleaseGate {
	let armed = false;
	let heldBy: object | undefined;
	const reached = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<void>();
	const hold = async (owner: object, sql: string): Promise<void> => {
		if (!armed || !releaseStatement(sql, leaseTable)) return;
		armed = false;
		heldBy = owner;
		reached.resolve();
		await go.promise;
	};
	const end = (owner: object) => {
		if (heldBy === owner) ended.resolve();
	};
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe: (sql, values) => client.unsafe(sql, values),
		async transaction(work) {
			const owner = {};
			try {
				return await client.transaction(transaction =>
					work({
						async unsafe(sql, values) {
							await hold(owner, sql);
							return transaction.unsafe(sql, values);
						},
					}),
				);
			} finally {
				end(owner);
			}
		},
		end: () => client.end?.() ?? Promise.resolve(),
	};
	if (client.reserve) {
		wrapped.reserve = async (): Promise<SqlSessionStorageReservedConnection> => {
			const connection = await client.reserve?.();
			if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
			const owner = {};
			const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
				await hold(owner, sql);
				try {
					return await connection.unsafe(sql, values);
				} finally {
					if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql)) end(owner);
				}
			};
			return {
				unsafe,
				release: async () => {
					try {
						return await connection.release();
					} finally {
						end(owner);
					}
				},
				close: async () => {
					try {
						return await connection.close();
					} finally {
						end(owner);
					}
				},
			};
		};
	}
	return {
		client: wrapped,
		arm() {
			armed = true;
		},
		reached: reached.promise,
		go: () => go.resolve(),
		ended: ended.promise,
	};
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const late of [true, false]) {
		it.skipIf(!url)(
			`${adapter}: ${late ? "a release whose delete lands after the store claimed the session again leaves the new claim's lease" : "control: a release that ended before the store claimed again leaves the new claim's lease"}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const gates: ReleaseGate[] = [];
				const store = await db.open({
					wrap(client) {
						const made = releaseGate(client, db.leaseTable);
						gates.push(made);
						return made.client;
					},
				});
				const [gate] = gates;
				if (!gate) throw new Error("UNKNOWN: no release gate");
				const first = await store.acquireSessionClaim?.(ID, FILE);
				if (typeof first !== "function") throw new Error("UNKNOWN: the first claim was refused");
				const [held] = await db.leases(ID);
				if (!held) throw new Error("UNKNOWN: the first claim left no lease row");
				let second: (() => void) | null | undefined;
				try {
					gate.arm();
					first();
					await mustObserve(gate.reached, "the old release's statement held before it is sent");
					if (!late) {
						gate.go();
						await mustObserve(gate.ended, "the end of the old release's transaction");
					}
					const again = store.acquireSessionClaim?.(ID, FILE);
					if (!again) throw new Error("UNKNOWN: the store has no acquire");
					const phase = await Promise.race([
						again.then(release => (typeof release === "function" ? "claimed" : "refused")),
						Bun.sleep(10_000).then(() => "waiting"),
					]);
					if (phase !== "claimed") {
						gate.go();
						second = await again;
						throw new Error(`UNKNOWN: the store's second claim was ${phase} while the old release was held`);
					}
					second = await again;
					const before = (await db.leases(ID)).map(lease => lease.holder);
					gate.go();
					await mustObserve(gate.ended, "the end of the old release's transaction");
					const left = (await db.leases(ID)).map(lease => lease.holder);
					console.log("LATE-RELEASE", JSON.stringify({ adapter, late, before: before.length, left: left.length }));
					expect({ before, left }).toEqual({ before: [held.holder], left: [held.holder] });
				} finally {
					gate.go();
					if (typeof second === "function") second();
					await store.drain().catch(() => undefined);
				}
			},
			40_000,
		);
	}
}
