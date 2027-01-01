/**
 * After a write whose COMMIT's answer was lost, the store waits for the write's transaction to end, and the caller's
 * read-back of the write then runs within the same deadline: nothing after that deadline decides the write's
 * outcome. The staging set of a streamed write that lost its answer goes on its own once that deadline passed, so it
 * neither holds the read-back nor takes a connection of the store's small pool from it; and a read-back whose answer
 * arrives at or past the deadline is as late as one the timer cut. On PostgreSQL the wait queues at the pool's lane
 * gate as a bulk write: behind a full lane it still ends at its deadline, and a slot the gate gives it after that
 * goes back at once, with no statement sent on it.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type SessionStorageWriter,
	SessionWriteOutcomeUnknownError,
	setReadBackDeadline,
	withinReadBackDeadline,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { pgLaneGate } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-lanes";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, STILL, until } from "./sql-session-lease-fixture";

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

/** A connection the store's client reserved in the lane cases, and what the store did with it. */
interface LaneTicket {
	/** Each statement sent on it, recorded when `unsafe` was called, before its answer. */
	statements: string[];
	releases: number;
	closes: number;
	/** Whether it ran an append (PostgreSQL's append statement, `DialectQueries.pgAppend`, starts so). */
	append?: boolean;
	/** Whether it wrote the session row of the path the case creates. */
	create?: boolean;
	/** The connection the store's client gave for it. */
	given?: object;
}

const POSTGRES_URL = LEASE_BACKENDS.find(backend => backend.adapter === "postgres")?.url;

for (const late of [true, false]) {
	it.skipIf(!POSTGRES_URL)(
		late
			? "a PostgreSQL lost write's wait queued in the bulk lane ends at its deadline, and the slot it gets past it goes back with no statement sent"
			: "control: a PostgreSQL lost write's wait queued in the bulk lane opens its transaction on a slot it gets in time",
		async () => {
			// If this regresses, the wait for a lost write's transaction goes past the pool's lane gate or into its
			// interactive lane, holds the write past the store's deadline behind a full lane, sends its transaction's
			// opening on a connection the gate gives it past the deadline, or keeps that connection's slot, so the
			// store's next transaction never gets a connection.
			await using db = await openLeaseDb("postgres", POSTGRES_URL ?? "");
			const created = db.dir.join("lanes", "created.jsonl");
			const tickets: LaneTicket[] = [];
			const lost = Object.assign(new Error("the create's COMMIT answer was lost"), { code: LOST.postgres });
			const letHolderGo = Promise.withResolvers<void>();
			let client: SqlSessionStorageClient | undefined;
			// The holder's writer, opened once the store is.
			const writers: { holder?: SessionStorageWriter } = {};
			let holder: Promise<void> | undefined;
			let armed = false;
			let holdAppend = true;
			let holderHeld = false;
			let lostAt: number | undefined;
			// How many connections the store's client had reserved when the create's answer was lost.
			let atLost = 0;
			// Reservations waiting in the bulk lane of the store's client's gate (one gate per client: see pgLaneGate).
			const queuedBehind = (): number => {
				if (!client) return 0;
				return pgLaneGate(client)?.waiting("bulk") ?? 0;
			};
			const store = await db.open({
				lease: STILL,
				load: false,
				// The client's own pool can give more connections than the gate's one slot.
				poolMax: 3,
				wrap: inner => {
					client = {
						options: { ...inner.options, max: 1 },
						unsafe: (query, params) => inner.unsafe(query, params),
						end: () => inner.end?.() ?? Promise.resolve(),
						transaction: work => inner.transaction(work),
						reserve: async () => {
							const ticket: LaneTicket = { statements: [], releases: 0, closes: 0 };
							tickets.push(ticket);
							const connection = await inner.reserve!();
							const given: SqlSessionStorageReservedConnection = {
								unsafe: async (query, params) => {
									ticket.statements.push(query);
									if (query.startsWith("WITH size AS MATERIALIZED")) ticket.append = true;
									const row = /^(INSERT|UPDATE)\s/i.test(query);
									if (row && params?.includes(created)) ticket.create = true;
									if (armed && query === "COMMIT" && ticket.create && lostAt === undefined) {
										// The create holds the gate's only slot: an append queues behind it in the bulk lane.
										holder = writers.holder?.append(`${JSON.stringify({ line: "holder" })}\n`).then(() => {});
										await until(() => queuedBehind() === 1, 10_000, { what: "the holder queued" });
										// The COMMIT runs, and its answer is lost.
										await connection.unsafe(query, params);
										lostAt = performance.now();
										atLost = tickets.length;
										throw lost;
									}
									if (armed && query === "COMMIT" && ticket.append && holdAppend) {
										// The holder keeps the slot the create gave back.
										holdAppend = false;
										holderHeld = true;
										await letHolderGo.promise;
									}
									return connection.unsafe(query, params);
								},
								release: () => {
									ticket.releases++;
									return connection.release();
								},
								close: () => {
									ticket.closes++;
									return connection.close();
								},
							};
							ticket.given = given;
							return given;
						},
					};
					return client;
				},
			});
			if (!client) throw new Error("UNKNOWN: the store was not opened on the case's client");
			const lanes = pgLaneGate(client);
			if (lanes?.slots !== 1) throw new Error(`UNKNOWN: no lane gate of one slot (${lanes?.slots})`);
			// The gate's connection for each client connection the store got: a slot the store never gave back (a
			// broken build) is given back once the case measured it, so the follower and the fixture's drain can end.
			const gated = new Map<object, { release(): void | Promise<void> }>();
			const reserveGated = lanes.reserve.bind(lanes);
			const keepGated: typeof lanes.reserve = async (lane, reserving) => {
				let connection: object | undefined;
				const given = await reserveGated(lane, async () => {
					const reserved = await reserving();
					connection = reserved;
					return reserved;
				});
				if (connection) gated.set(connection, given);
				return given;
			};
			lanes.reserve = keepGated;
			const holderPath = db.dir.join("lanes", "holder.jsonl");
			const followerPath = db.dir.join("lanes", "follower.jsonl");
			await store.writeText(holderPath, `${JSON.stringify({ writer: "holder" })}\n`);
			await store.writeText(followerPath, `${JSON.stringify({ writer: "follower" })}\n`);
			writers.holder = store.openWriter(holderPath, { flags: "a" });
			const followerWriter = store.openWriter(followerPath, { flags: "a" });
			await store.drain();
			armed = true;
			const write = store
				.writeTextAtomic(created, `${JSON.stringify({ created: true })}\n`, { expectedSize: null })
				.then(
					() => "resolved" as const,
					(error: unknown) => error,
				);
			let endedAt: number | undefined;
			void write.then(() => {
				endedAt = performance.now();
			});
			let follower: Promise<void> | undefined;
			try {
				// The wait queued at the gate, or the store's client reserved a connection for it, or the write ended.
				const waiting = () => lanes.waiting("bulk") + lanes.waiting("interactive");
				const reservedSince = () => tickets.length - atLost;
				const shown = () => endedAt !== undefined || (holderHeld && (waiting() > 0 || reservedSince() > 1));
				await until(shown, SETTLE_BY_MS, { what: "the lost write's wait queued behind the holder" });
				if (lostAt === undefined) throw new Error("UNKNOWN: the create's COMMIT answer was not lost");
				// The holder keeps the only slot, the wait queues behind it in the bulk lane, and the store's client
				// reserved no connection for the wait.
				const queued = {
					held: lanes.held,
					bulk: lanes.waiting("bulk"),
					interactive: lanes.waiting("interactive"),
					reserved: tickets.length - atLost,
				};
				expect(queued).toEqual({ held: 1, bulk: 1, interactive: 0, reserved: 1 });
				follower = followerWriter.append(`${JSON.stringify({ line: "follower" })}\n`).then(() => {});
				follower.catch(() => undefined);
				await until(() => lanes.waiting("bulk") === 2, 10_000, { what: "the follower queued behind the wait" });
				if (late) {
					const left = Math.max(0, SETTLE_BY_MS - (performance.now() - lostAt));
					const byDeadline = await Promise.race([write, Bun.sleep(left).then(() => "pending" as const)]);
					// By the deadline, while the holder still keeps the only slot.
					const atDeadline = {
						unknown: byDeadline instanceof SessionWriteOutcomeUnknownError,
						cause: byDeadline instanceof Error && byDeadline.cause === lost,
						inTime: endedAt !== undefined && endedAt - lostAt <= SETTLE_BY_MS,
						reserved: tickets.length - atLost,
					};
					expect(atDeadline).toEqual({ unknown: true, cause: true, inTime: true, reserved: 1 });
				}
				letHolderGo.resolve();
				await holder;
				const appended = follower.then(() => "appended" as const);
				const followed = await Promise.race([appended, Bun.sleep(10_000).then(() => "stuck" as const)]);
				const outcome = await write;
				// The wait's reservation: the first the gate gave once the holder let its slot go that ran no append.
				const wait = tickets.slice(atLost + 1).find(ticket => !ticket.append);
				if (late) {
					const gaveBack = { followed, sent: wait?.statements, releases: wait?.releases, closes: wait?.closes };
					expect(gaveBack).toEqual({ followed: "appended", sent: [], releases: 1, closes: 0 });
				} else {
					const opened = { outcome, followed, opened: wait?.statements[0]?.startsWith("BEGIN") ?? false };
					expect(opened).toEqual({ outcome: "resolved", followed: "appended", opened: true });
				}
				await store.drain();
				const after = { held: lanes.held, bulk: lanes.waiting("bulk"), interactive: lanes.waiting("interactive") };
				expect(after).toEqual({ held: 0, bulk: 0, interactive: 0 });
			} finally {
				letHolderGo.resolve();
				await holder?.catch(() => undefined);
				// A connection the store sent nothing on and never gave back still holds the gate's slot (see `gated`).
				for (const ticket of tickets) {
					if (ticket.given && ticket.statements.length === 0 && ticket.releases + ticket.closes === 0) {
						await gated.get(ticket.given)?.release();
					}
				}
				await follower?.catch(() => undefined);
				await write;
			}
		},
		30_000,
	);
}
