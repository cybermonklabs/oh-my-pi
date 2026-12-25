/**
 * A compaction's first resume record, built from every entry before core appends the compaction
 * (`SessionManager.appendCompactionBuilt`), on a SQL store that claims sessions: the store's heartbeats keep running
 * while it builds, so the claim stays confirmed, and a write transaction open when the build starts commits at once
 * instead of idling past the store's own idle cap. Runs against PostgreSQL (and the heartbeat case against MySQL) when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { slowSessionText, storedCompaction } from "./resume-record-yield-fixture";
import { type LeaseDb, openLeaseDb, ROW_LEASE_BACKENDS, reserveWrapped, until } from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: heartbeats run on the store's own interval timer against the database,
// which no fake timer reaches.

const SESSION_ID = "01a1f300-0000-7000-8000-0000000000y2";
/**
 * A heartbeat every 200 ms; a claim stays confirmed for 800 ms after the send of the last answered heartbeat; on
 * PostgreSQL a write transaction may idle for 600 ms (`postgresWriteIdleCapMs`).
 */
const LEASE = { expiryMs: 1000, heartbeatMs: 200 };
/** Entries whose carry key the build asks twice each: a build from every entry of them takes about 3 s. */
const SLOW_ENTRIES = 1500;

/** `client`, every statement of which `observe` sees as it is sent, and, after its answer, `answered` with it. */
function observedClient(
	client: SqlSessionStorageClient,
	observe: { sent(query: string): void; answered(query: string): void; failed(query: string, error: unknown): void },
): SqlSessionStorageClient {
	const seen = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			observe.sent(query);
			let result: SqlSessionStorageResult;
			try {
				result = await executor.unsafe(query, values);
			} catch (error) {
				observe.failed(query, error);
				throw error;
			}
			observe.answered(query);
			return result;
		},
	});
	return {
		options: client.options,
		unsafe: seen(client).unsafe,
		transaction: callback => client.transaction(transaction => callback(seen(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, seen),
	};
}

/** The session of {@link SLOW_ENTRIES} slow entries, written to `db`'s store, opened and claimed by a manager. */
async function openClaimedSession(db: LeaseDb, client: (client: SqlSessionStorageClient) => SqlSessionStorageClient) {
	const storage = await db.open({ lease: LEASE, wrap: client });
	const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	const session = slowSessionText(SESSION_ID, "/project", SLOW_ENTRIES);
	await storage.writeText(file, session.text);
	await storage.drain();
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	await manager.claimOpenedSession();
	const confirmed = () => storage.sessionClaimConfirmed?.(SESSION_ID, file) === true;
	await until(confirmed, 10_000, { what: "the claim to be confirmed" });
	return { storage, manager, file, confirmed, ...session };
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a resume record built from every entry under a live claim (${adapter})`, () => {
		it("keeps the heartbeats running, so the claim stays confirmed throughout the build", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const heartbeat = new RegExp(`^UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
			const beats: number[] = [];
			const { storage, manager, file, keptId, confirmed } = await openClaimedSession(db, client =>
				observedClient(client, {
					sent: query => {
						if (heartbeat.test(query)) beats.push(performance.now());
					},
					answered: () => {},
					failed: () => {},
				}),
			);
			// A beat before the build opens its first gap.
			await until(() => beats.length > 0, 5_000, { what: "a heartbeat before the build" });
			const samples: boolean[] = [];
			const sampler = setInterval(() => samples.push(confirmed()), 20);
			const start = performance.now();
			let compactionId: string | undefined;
			try {
				compactionId = await manager.appendCompactionBuilt("summary", undefined, keptId, 1000);
				await manager.flush();
			} finally {
				clearInterval(sampler);
			}
			const end = performance.now();
			// The beat after the build closes its last gap.
			await until(() => beats.some(at => at > end), 5_000, { what: "a heartbeat after the build" });
			let longestGap = 0;
			for (let index = 1; index < beats.length; index++) {
				if (beats[index]! < start || beats[index - 1]! > end) continue;
				longestGap = Math.max(longestGap, beats[index]! - beats[index - 1]!);
			}
			const stored = await db.row(file);
			await manager.close();

			expect(end - start).toBeGreaterThan(LEASE.expiryMs);
			expect(longestGap).toBeLessThan(LEASE.expiryMs - LEASE.heartbeatMs);
			expect(samples.length).toBeGreaterThan(0);
			expect(samples.every(Boolean)).toBe(true);
			expect(storage.sessionClaimLost?.(SESSION_ID)).toBe(false);
			expect(storedCompaction(stored?.content ?? "", compactionId ?? "").resume?.entryCount).toBe(SLOW_ENTRIES);
		}, 120_000);
	});
}

const POSTGRES = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "postgres");

describe.skipIf(!POSTGRES?.url)(
	"a resume record built from every entry while a write transaction is open (postgres)",
	() => {
		it("lets a write transaction open when the build starts commit before the record is built", async () => {
			await using db = await openLeaseDb("postgres", POSTGRES?.url ?? "");
			const sessionRows = new RegExp(`(?:"[^"]+"\\.)?${db.table}(?:_parts)?(?![A-Za-z0-9_])`);
			let armed = false;
			const build: { start?: () => void } = {};
			let buildStartedAt: number | undefined;
			let commitAnsweredAt: number | undefined;
			let commitError: unknown;
			let inBuiltTransaction = false;
			const { manager, file, keptId } = await openClaimedSession(db, client =>
				observedClient(client, {
					sent: () => {},
					answered: query => {
						if (inBuiltTransaction && query === "COMMIT") {
							commitAnsweredAt = performance.now();
							inBuiltTransaction = false;
						}
						// The append's statement has its answer; its COMMIT is not sent yet: the build starts now.
						if (armed && sessionRows.test(query) && !/^\s*SELECT/i.test(query)) {
							armed = false;
							inBuiltTransaction = true;
							buildStartedAt = performance.now();
							build.start?.();
						}
					},
					failed: (query, error) => {
						if (inBuiltTransaction && query === "COMMIT") {
							commitError = error;
							inBuiltTransaction = false;
						}
					},
				}),
			);
			let built: Promise<string | undefined> | undefined;
			let builtAt: number | undefined;
			build.start = () => {
				built = manager.appendCompactionBuilt("summary", undefined, keptId, 1000).then(id => {
					builtAt = performance.now();
					return id;
				});
			};
			armed = true;
			manager.appendMessage({ role: "user", content: "the turn whose append is open", timestamp: Date.now() });
			await until(() => built !== undefined, 10_000, { what: "the build to start" });
			const compactionId = await built;
			await manager.flush();
			const stored = await db.row(file);
			await manager.close();

			expect(commitError).toBeUndefined();
			expect(commitAnsweredAt).toBeDefined();
			expect(builtAt! - buildStartedAt!).toBeGreaterThan(LEASE.expiryMs);
			expect(commitAnsweredAt!).toBeLessThan(builtAt!);
			expect(storedCompaction(stored?.content ?? "", compactionId ?? "").resume?.entryCount).toBe(SLOW_ENTRIES);
		}, 120_000);
	},
);
