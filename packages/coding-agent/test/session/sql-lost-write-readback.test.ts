/**
 * After a write whose COMMIT's answer was lost, the store waits for the write's transaction to end, and the caller's
 * read-back of the write then runs within the same deadline: nothing after that deadline decides the write's
 * outcome. The staging set of a streamed write that lost its answer goes on its own once that deadline passed, so it
 * neither holds the read-back nor takes a connection of the store's small pool from it; and a read-back whose answer
 * arrives at or past the deadline is as late as one the timer cut.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SessionWriteOutcomeUnknownError,
	setReadBackDeadline,
	withinReadBackDeadline,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageTransaction } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

/** The store's wait for a lost write's transaction (`LEASE_CLAIM_LOCK_BOUND_MS`), and slack for the batch to settle. */
const SETTLE_BY_MS = 5_650;
/** How long the answer of the staging set's removal is kept from the store in the held case. */
const CLEANUP_HOLD_MS = 8_000;

const LOST = { postgres: "ERR_POSTGRES_CONNECTION_CLOSED", mysql: "ERR_MYSQL_CONNECTION_CLOSED" } as const;

for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	for (const held of [false, true]) {
		it.skipIf(!url)(
			held
				? `a streamed batch that lost its COMMIT's answer is read back and kept by the deadline while its staging set's removal stalls (${adapter})`
				: `control: a streamed batch that lost its COMMIT's answer is read back and kept when its staging set goes at once (${adapter})`,
			async () => {
				// If this regresses, the removal of the write's staging set holds the batch past the store's deadline,
				// so a batch the store kept fails as indeterminate, leaves memory, and the next write removes it from the
				// store too. Or the removal is sent while the read-back still runs, and takes a connection of the
				// store's pool from it.
				await using db = await openLeaseDb(dialect, url ?? "");
				await using cleanup = new AsyncDisposableStack();
				useAgentDir(cleanup, db.dir.join("agent"));
				const cleanupSeen = Promise.withResolvers<void>();
				const letCleanupGo = Promise.withResolvers<void>();
				const marker = "kept-after-a-lost-answer";
				let armed = false;
				let lostAt: number | undefined;
				let cleanupAt: number | undefined;
				let settledAt: number | undefined;
				let cleanupSent = false;
				const swap = (query: string) =>
					/^UPDATE\s/i.test(query) && query.includes(`${db.table}_parts`) && / SET path = /i.test(query);
				// The removal's first statement: PostgreSQL's DELETE; on MySQL and MariaDB the look for the set's parts
				// that comes before a DELETE (one that finds no row still locks a gap there), which finds none once the
				// swap committed.
				const stagingDelete = (query: string, params: readonly unknown[] | undefined) =>
					(/^DELETE\s/i.test(query) || query.startsWith("SELECT 1 AS found FROM ")) &&
					query.includes(`${db.table}_parts`) &&
					(params ?? []).some(value => typeof value === "string" && value.includes("#staging-"));
				const lose = (): never => {
					lostAt = performance.now();
					throw Object.assign(new Error("the swap's COMMIT answer was lost"), { code: LOST[dialect] });
				};
				const executor = (
					target: SqlSessionStorageTransaction,
					state: { swapped: boolean },
				): SqlSessionStorageTransaction => ({
					unsafe: async (query, params) => {
						if (armed && lostAt !== undefined && !cleanupSent && stagingDelete(query, params)) {
							cleanupSent = true;
							cleanupAt = performance.now();
							cleanupSeen.resolve();
							if (held) await Promise.race([letCleanupGo.promise, Bun.sleep(CLEANUP_HOLD_MS)]);
						}
						const result = await target.unsafe(query, params);
						if (armed && swap(query)) state.swapped = true;
						// PostgreSQL's COMMIT is the store's own statement: it runs, and its answer is lost.
						if (state.swapped && query === "COMMIT" && lostAt === undefined) lose();
						return result;
					},
				});
				const store = await db.open({
					lease: STILL,
					wrap: client => ({
						options: client.options,
						unsafe: (query, params) => client.unsafe(query, params),
						end: () => client.end?.() ?? Promise.resolve(),
						// A MySQL-family transaction's COMMIT is the driver's: it runs, and its answer is lost.
						transaction: async work => {
							const state = { swapped: false };
							const result = await client.transaction(transaction => work(executor(transaction, state)));
							if (state.swapped && lostAt === undefined) lose();
							return result;
						},
						reserve: async () => {
							const connection = await client.reserve!();
							const state = { swapped: false };
							return {
								...executor(connection, state),
								release: () => connection.release(),
								close: () => connection.close(),
							};
						},
					}),
				});
				const cwd = db.dir.join("project");
				fs.mkdirSync(cwd, { recursive: true });
				const manager = SessionManager.create(
					cwd,
					SessionManager.getDefaultSessionDir(cwd, undefined, store),
					store,
					{
						suppressBreadcrumb: true,
					},
				);
				cleanup.defer(() => manager.close().catch(() => undefined));
				await manager.ensureOnDisk();
				manager.appendCustomEntry("before-the-batch", {});
				await manager.flush();
				const file = manager.getSessionFile();
				if (!file) throw new Error("UNKNOWN: the session has no file");
				const notices: string[] = [];
				manager.onPersistenceError(error => notices.push(error.name));
				armed = true;
				const batch = manager
					.appendEntriesAtomically(() => manager.appendCustomEntry(marker, {}))
					.then(
						() => "resolved",
						(error: Error) => error.name,
					)
					.finally(() => {
						settledAt = performance.now();
					});
				try {
					// The removal goes at the store's deadline: wait past it.
					const reached = await Promise.race([
						cleanupSeen.promise.then(() => true),
						Bun.sleep(SETTLE_BY_MS + 5_000).then(() => false),
					]);
					if (!reached || lostAt === undefined) {
						throw new Error("UNKNOWN: the swap's answer was not lost, or its staging set's removal was not sent");
					}
					if (!((await db.row(file))?.content ?? "").includes(marker)) {
						throw new Error("UNKNOWN: the swap did not commit before its answer was lost");
					}
					const left = Math.max(0, SETTLE_BY_MS - (performance.now() - lostAt));
					const atDeadline = await Promise.race([batch, Bun.sleep(left).then(() => "pending")]);
					letCleanupGo.resolve();
					await batch;
					const inMemory = manager.getEntries().some(entry => JSON.stringify(entry).includes(marker));
					manager.appendCustomEntry("after-the-batch", {});
					await manager.flush();
					const storedAfterNextWrite = ((await db.row(file))?.content ?? "").includes(marker);
					// The removal was sent once the read-back was over: the batch had settled.
					const cleanupAfterReadBack =
						cleanupAt !== undefined && settledAt !== undefined && cleanupAt >= settledAt;
					expect({ atDeadline, inMemory, storedAfterNextWrite, notices, cleanupAfterReadBack }).toEqual({
						atDeadline: "resolved",
						inMemory: true,
						storedAfterNextWrite: true,
						notices: [],
						cleanupAfterReadBack: true,
					});
				} finally {
					letCleanupGo.resolve();
					await batch;
				}
			},
			30_000,
		);
	}
}

for (const late of [false, true]) {
	it(
		late
			? "a read-back whose answer arrives past its deadline is indeterminate, before the deadline's timer runs"
			: "control: a read-back whose answer arrives before its deadline gives its answer",
		async () => {
			// If this regresses, an answer that arrives past the deadline, but before the timer's turn, decides the
			// write's outcome after the bound the store gave it.
			const start = performance.now();
			const deadline = start + 50;
			let now = start;
			const clock = spyOn(performance, "now").mockImplementation(() => now);
			try {
				const error = new Error("the COMMIT's answer was lost");
				setReadBackDeadline(error, deadline);
				let read = false;
				const outcome = await withinReadBackDeadline("/probe/session.jsonl", error, async () => {
					read = true;
					// The answer arrives at this clock, in the same turn: the deadline's timer has not run.
					now = late ? deadline + 1 : deadline - 1;
					return "the answer";
				}).catch((failure: unknown) => failure);
				if (!read) throw new Error("UNKNOWN: the read-back did not run");
				expect(outcome instanceof SessionWriteOutcomeUnknownError ? "indeterminate" : outcome).toBe(
					late ? "indeterminate" : "the answer",
				);
			} finally {
				clock.mockRestore();
			}
		},
	);
}
