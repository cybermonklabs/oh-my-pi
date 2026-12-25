/**
 * A reducer's first read on a session whose manager holds every entry, through `SessionManager.readReducerWindow`
 * (the memory retain's read), while a write transaction of a PostgreSQL store that claims sessions is open: the read
 * folds the reducer a slice of the event loop at a time, so the transaction's COMMIT is sent and answered while the
 * fold runs, instead of idling past the store's own idle cap (`postgresWriteIdleCapMs`, 600 ms under `LEASE`). It
 * waits in real time: the cap is the database's own timeout. Runs when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isRecord } from "@oh-my-pi/pi-utils";
import { SLOW_TYPE, slowSessionText } from "./resume-record-yield-fixture";
import { openLeaseDb, ROW_LEASE_BACKENDS, reserveWrapped, until } from "./sql-session-lease-fixture";

const SESSION_ID = "01a1f300-0000-7000-8000-0000000000y3";
const LEASE = { expiryMs: 1000, heartbeatMs: 200 };
const SLOW_ENTRIES = 1500;
const STEP_MS = 1;

function work(ms: number): void {
	const end = Bun.nanoseconds() + ms * 1e6;
	while (Bun.nanoseconds() < end) {}
}

const slowReducer: SessionReducer<{ count: number }, number, void> = {
	id: "test.reducer-read-yield.slow",
	version: 1,
	scope: "file",
	retains: "the count of slow entries",
	init: () => ({ count: 0 }),
	step(state, entry: SessionEntry) {
		if (entry.type !== "custom_message" || entry.customType !== SLOW_TYPE) return;
		work(STEP_MS);
		state.count++;
	},
	read: state => state.count,
	validate: (state): state is { count: number } => isRecord(state) && typeof state.count === "number",
};

function observedClient(
	client: SqlSessionStorageClient,
	observe: { answered(query: string): void; failed(query: string, error: unknown): void },
): SqlSessionStorageClient {
	const seen = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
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

const POSTGRES = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "postgres");

describe.skipIf(!POSTGRES?.url)("a reducer's first read while a write transaction is open (postgres)", () => {
	it("lets the open write transaction commit while the read folds every entry", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES?.url ?? "");
		const sessionRows = new RegExp(`(?:"[^"]+"\\.)?${db.table}(?:_parts)?(?![A-Za-z0-9_])`);
		let armed = false;
		const read: { start?: () => void } = {};
		let commitAnsweredAt: number | undefined;
		let commitError: unknown;
		let inArmedTransaction = false;
		const storage = await db.open({
			lease: LEASE,
			wrap: client =>
				observedClient(client, {
					answered: query => {
						if (inArmedTransaction && query === "COMMIT") {
							commitAnsweredAt = performance.now();
							inArmedTransaction = false;
						}
						if (armed && sessionRows.test(query) && !/^\s*SELECT/i.test(query)) {
							armed = false;
							inArmedTransaction = true;
							read.start?.();
						}
					},
					failed: (query, error) => {
						if (inArmedTransaction && query === "COMMIT") {
							commitError = error;
							inArmedTransaction = false;
						}
					},
				}),
		});
		const file = path.join(db.dir.path(), "sessions", "-project-", `2026-12-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
		await storage.writeText(file, slowSessionText(SESSION_ID, "/project", SLOW_ENTRIES).text);
		await storage.drain();
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		await manager.claimOpenedSession();
		await until(() => storage.sessionClaimConfirmed?.(SESSION_ID, file) === true, 10_000, {
			what: "the claim to be confirmed",
		});

		let answer: Promise<number> | undefined;
		let readStartedAt: number | undefined;
		let readEndedAt: number | undefined;
		read.start = () => {
			readStartedAt = performance.now();
			answer = manager
				.readReducerWindow(slowReducer, undefined, () => ({ entries: [], coalesceGap: 0, byteLimit: 1 }))
				.then(count => {
					readEndedAt = performance.now();
					return count;
				});
		};
		armed = true;
		manager.appendMessage({ role: "user", content: "the turn whose append is open", timestamp: Date.now() });
		await until(() => answer !== undefined, 10_000, { what: "the read to start" });
		const count = await answer;
		await manager.flush();
		await manager.close();

		expect(commitError).toBeUndefined();
		expect(commitAnsweredAt).toBeDefined();
		expect(commitAnsweredAt!).toBeLessThan(readEndedAt!);
		expect(readEndedAt! - readStartedAt!).toBeGreaterThan(LEASE.expiryMs);
		expect(count).toBe(SLOW_ENTRIES);
	}, 120_000);
});
