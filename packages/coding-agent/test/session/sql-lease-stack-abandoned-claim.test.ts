/**
 * The batch read-back fix composed with the lease stack.
 *
 * PostgreSQL: a claim attempt that its reply bound gave up on, whose reserved connection the store closed, sends
 * nothing more, not even the read that confirms the claim ({@link SqlSessionStorage}'s `#confirmClaim`). Its
 * controls: a claim whose connection is lost after its insert was sent, before the bound, confirms the claim with one
 * read.
 *
 * MySQL: the lease stack's acquire tries a claim again after an outage, with a new claim of the session. While the
 * attempt the bound gave up on still holds the lease row's lock, that try fails at once: the store keeps the attempt
 * by its session, not by its claim, so the try sends no locking read that would wait behind that lock.
 *
 * Instrument: the store's client is wrapped. A withheld answer runs on the server first and is then kept from the
 * store. A real driver rejects a call in flight on a connection that is closed; so, when the store closes the
 * reserved connection a withheld call runs on, that call rejects with the error the driver gives on that closed
 * connection (read from it with one more call).
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, until, userTurn } from "./sql-session-lease-fixture";

/** How long F and C keep their answer from the store at most. */
const LONG_HOLD_MS = 20_000;

type Where = "client" | "transaction" | "reserved";

interface Ctx {
	query: string;
	values: unknown[] | undefined;
	where: Where;
	conn: number;
	run: () => Promise<unknown>;
	/** Reserved connections: close it as the store would (recorded as the test's close). */
	close?: () => Promise<void>;
	/** Reserved connections: resolves with the driver's error once the connection was closed. */
	closed?: Promise<unknown>;
}

interface State {
	sent: Array<{ at: number; where: Where; conn: number; query: string }>;
	closes: Array<{ at: number; conn: number; by: "store" | "test" }>;
	open: number;
	intercept: (ctx: Ctx) => Promise<unknown>;
}

function newState(): State {
	return { sent: [], closes: [], open: 0, intercept: ctx => ctx.run() };
}

function wrap(client: SqlSessionStorageClient, state: State): SqlSessionStorageClient {
	let next = 0;
	const exec = (
		target: SqlSessionStorageTransaction,
		where: Where,
		conn: number,
		extra: Pick<Ctx, "close" | "closed"> = {},
	): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => {
			state.sent.push({ at: performance.now(), where, conn, query });
			return state.intercept({
				query,
				values: values as unknown[] | undefined,
				where,
				conn,
				run: () => target.unsafe(query, values),
				...extra,
			}) as ReturnType<SqlSessionStorageTransaction["unsafe"]>;
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client, "client", 0).unsafe(query, values),
		transaction: async work => {
			const conn = ++next;
			state.open++;
			try {
				return await client.transaction(transaction => work(exec(transaction, "transaction", conn)));
			} finally {
				state.open--;
			}
		},
		reserve: async () => {
			const reserve = client.reserve?.bind(client);
			if (!reserve) throw new Error("UNKNOWN: the client has no reserve()");
			const connection = await reserve();
			const conn = ++next;
			state.open++;
			let ended = false;
			const end = () => {
				if (!ended) state.open--;
				ended = true;
			};
			const closed = Promise.withResolvers<unknown>();
			closed.promise.catch(() => undefined);
			let closing: Promise<void> | undefined;
			const closeAs = (by: "store" | "test") => {
				closing ??= (async () => {
					state.closes.push({ at: performance.now(), conn, by });
					try {
						await connection.close();
					} finally {
						end();
					}
					let driverError: unknown = new Error("UNKNOWN: the closed connection answered a call");
					try {
						await connection.unsafe("SELECT 1");
					} catch (err) {
						driverError = err;
					}
					closed.resolve(driverError);
				})();
				return closing;
			};
			return {
				...exec(connection, "reserved", conn, { close: () => closeAs("test"), closed: closed.promise }),
				release: async () => {
					try {
						await connection.release();
					} finally {
						end();
					}
				},
				close: () => closeAs("store"),
			};
		},
		end: () => client.end?.() ?? Promise.resolve(),
	};
}

/** Run the call, then keep its answer from the store until `go`; a close of its reserved connection rejects it. */
async function withhold(ctx: Ctx, go: Promise<void>): Promise<unknown> {
	const result = await ctx.run();
	if (!ctx.closed) {
		await go;
		return result;
	}
	const first = await Promise.race([
		go.then(() => ({ closed: false as const })),
		ctx.closed.then(error => ({ closed: true as const, error })),
	]);
	if (first.closed) throw first.error;
	return result;
}

interface Session {
	db: LeaseDb;
	manager: SessionManager;
	file: string;
	notices: string[];
}

async function openSession(
	cleanup: AsyncDisposableStack,
	adapter: "postgres" | "mysql",
	url: string,
	state: State,
): Promise<Session> {
	const temp = TempDir.createSync("@omp-lease-stack-abandoned-claim-");
	cleanup.defer(() => temp.removeSync());
	useAgentDir(cleanup, temp.join("agent"));
	const db = await openLeaseDb(adapter, url);
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const store = await db.open({ lease: STILL, wrap: client => wrap(client, state) });
	const cwd = temp.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	const notices: string[] = [];
	manager.onPersistenceError(error => notices.push(error.name));
	manager.appendMessage(userTurn("before the batch"));
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the session has no file");
	return { db, manager, file, notices };
}

function batchOf(manager: SessionManager, text: string): Promise<string> {
	return manager
		.appendEntriesAtomically(() => manager.appendMessage(userTurn(text)))
		.then(
			() => "persisted",
			(error: Error) => `rejected: ${error.name}`,
		);
}

const isClaimInsert = (db: LeaseDb, query: string) => query.includes(db.leaseTable) && /INSERT INTO/i.test(query);
const isConfirmRead = (db: LeaseDb, query: string) =>
	new RegExp(`^SELECT session_id FROM \\S*${db.leaseTable}\\S* WHERE holder IN`).test(query);
const isLeaseDelete = (db: LeaseDb, query: string) =>
	new RegExp(`DELETE FROM \\S*${db.leaseTable}\\b`, "i").test(query);

const postgresUrl = LEASE_BACKENDS.find(({ adapter }) => adapter === "postgres")?.url;

// Through a batch: nothing more from the attempt the bound gave up on.
for (const kind of ["abandoned", "lost"] as const) {
	it.skipIf(!postgresUrl)(
		kind === "abandoned"
			? "a batch's claim attempt that the bound gave up on, its connection closed, sends no confirming read"
			: "control: a batch's claim whose connection is lost after its insert was sent sends a confirming read",
		async () => {
			await using cleanup = new AsyncDisposableStack();
			const state = newState();
			let armed = false;
			let matched = false;
			let claimConn = -1;
			let driverErrorCode = "none";
			const reached = Promise.withResolvers<void>();
			const go = Promise.withResolvers<void>();
			// The store's database, once the session opened it: the intercept runs from the store's opening on.
			const opened: { db?: LeaseDb } = {};
			state.intercept = async ctx => {
				const hit = armed && !matched && opened.db !== undefined && isClaimInsert(opened.db, ctx.query);
				if (!hit) return ctx.run();
				matched = true;
				claimConn = ctx.conn;
				reached.resolve();
				try {
					if (kind === "lost") {
						if (!ctx.close) throw new Error("UNKNOWN: the claim's insert ran on no reserved connection");
						// The connection ends as the insert goes out: the store hears an outage after its write was sent.
						await ctx.close();
						return await ctx.run();
					}
					return await withhold(ctx, go.promise);
				} catch (err) {
					driverErrorCode = String((err as { code?: unknown }).code ?? (err as Error).message);
					throw err;
				}
			};
			const session = await openSession(cleanup, "postgres", postgresUrl ?? "", state);
			opened.db = session.db;
			armed = true;
			const batch = batchOf(session.manager, "confirm probe entry");
			let gaveUpAt = Number.POSITIVE_INFINITY;
			try {
				await Promise.race([
					reached.promise,
					batch.then(result => {
						throw new Error(`UNKNOWN: the batch ${result} before its claim ran`);
					}),
				]);
				await Promise.race([batch, Bun.sleep(LONG_HOLD_MS)]);
				// Time for a confirming read and its own bound (LEASE_RELEASE_BOUND_MS) to run.
				await Bun.sleep(3_500);
			} finally {
				go.resolve();
			}
			const result = await batch;
			const close = state.closes.find(c => c.conn === claimConn);
			gaveUpAt = close?.at ?? Number.POSITIVE_INFINITY;
			const confirmReads = state.sent.filter(s => s.at > gaveUpAt && isConfirmRead(session.db, s.query)).length;
			await until(() => state.open === 0, 10_000, { what: "the store's connections to go back" }).catch(
				() => undefined,
			);
			const closeStart = performance.now();
			await session.manager.close();
			await Bun.sleep(1_000);
			const deletes = state.sent.filter(s => s.at > closeStart && isLeaseDelete(session.db, s.query)).length;
			const driverError = driverErrorCode;
			console.info(`claim ${kind}`, {
				result,
				close,
				confirmReads,
				deletes,
				driverError,
				lease: state.sent
					.filter(s => s.query.includes(session.db.leaseTable))
					.map(s => `${Math.round(s.at - gaveUpAt)} ms ${s.where}#${s.conn}: ${s.query.slice(0, 120)}`),
			});
			if (!close) throw new Error("UNKNOWN: the claim's connection was never closed");
			if (kind === "lost") {
				expect({ confirmReads: confirmReads > 0 }).toEqual({ confirmReads: true });
				return;
			}
			if (close.by !== "store") throw new Error("UNKNOWN: the store did not close the claim's connection");
			// The release at close deletes the lease the repair after the batch claimed again, in every build: logged only.
			expect({ rejected: result.startsWith("rejected"), confirmReads }).toEqual({
				rejected: true,
				confirmReads: 0,
			});
		},
		60_000,
	);
}

// Through the store's own claim API.
const sessionId = "00000000-0000-4000-8000-000000000001";
const loss = () =>
	Object.assign(new Error("the claim connection closed"), {
		code: "ERR_POSTGRES_CONNECTION_CLOSED",
	});

for (const abandon of [false, true]) {
	it.skipIf(!postgresUrl)(
		abandon
			? "an acquired claim that the bound gave up on, its connection closed, sends no confirming read"
			: "control: an acquired claim whose connection is lost before the bound sends a confirming read",
		async () => {
			await using db = await openLeaseDb("postgres", postgresUrl ?? "");
			const reached = Promise.withResolvers<void>();
			const sawClose = Promise.withResolvers<void>();
			const letReplyGo = Promise.withResolvers<void>();
			const attempted: string[] = [];
			let armed = false;
			let passedThroughClose = false;
			const store = await db.open({
				lease: STILL,
				wrap: client => ({
					...client,
					options: client.options,
					unsafe: (query, params) => client.unsafe(query, params),
					transaction: work => client.transaction(work),
					end: () => client.end?.() ?? Promise.resolve(),
					reserve: async () => {
						const connection = await client.reserve!();
						let stalledClaim = false;
						return {
							unsafe: async (query, params) => {
								if (
									query.startsWith("SELECT session_id FROM ") &&
									query.includes(db.leaseTable) &&
									query.includes(" WHERE holder IN (")
								) {
									attempted.push(query);
								}
								const result = await connection.unsafe(query, params);
								if (armed && query.startsWith("INSERT INTO ") && query.includes(db.leaseTable)) {
									armed = false;
									stalledClaim = true;
									reached.resolve();
									if (abandon) await letReplyGo.promise;
									else await connection.close();
									throw loss();
								}
								return result;
							},
							release: () => connection.release(),
							close: async () => {
								try {
									await connection.close();
								} finally {
									if (stalledClaim) sawClose.resolve();
								}
							},
						};
					},
				}),
			});
			const file = `/probe/${sessionId}.jsonl`;
			armed = true;
			const start = performance.now();
			const acquisition = store.acquireSessionClaim!(sessionId, file, { waitMs: abandon ? 750 : 250 }).then(
				release => ({ release, error: null }),
				(error: Error) => ({ release: null, error }),
			);
			// Real PostgreSQL calls and the store's own timeout are both part of this test.
			const sawUpsert = await Promise.race([
				reached.promise.then(() => true),
				acquisition.then(() => false),
				Bun.sleep(3_500).then(() => false),
			]);
			let retainClaim: (() => void) | null = null;
			try {
				if (!sawUpsert) throw new Error("UNKNOWN: claim INSERT was not observed");
				let rowsAfterClose = -1;
				if (abandon) {
					retainClaim = store.claimSession!(sessionId, file);
					if (!retainClaim) throw new Error("UNKNOWN: unable to retain the same claim for the retry check");
					const early = await Promise.race([acquisition, Bun.sleep(3_500).then(() => null)]);
					if (!early?.error)
						throw new Error("UNKNOWN: the caller did not reject while the INSERT reply was withheld");
					passedThroughClose = await Promise.race([
						sawClose.promise.then(() => true),
						Bun.sleep(1_500).then(() => false),
					]);
					if (!passedThroughClose)
						throw new Error("UNKNOWN: the reserved connection was not closed by the deadline");
					rowsAfterClose = (await db.leases(sessionId)).length;
					console.info(
						`the caller rejected after ${Math.round(performance.now() - start)} ms, before the INSERT reply`,
					);
				}
				letReplyGo.resolve();
				const result = await acquisition;
				result.release?.();
				if (abandon) {
					// A second successful acquisition of the same claim proves the abandoned work has ended.
					await until(
						async () => {
							const release = await store.acquireSessionClaim!(sessionId, file, { waitMs: 500 }).catch(
								() => null,
							);
							release?.();
							return release !== null;
						},
						6_000,
						{ what: "the same claim to become usable after the attempt ended" },
					);
				}
				console.info(
					JSON.stringify({
						abandon,
						passedThroughClose,
						confirmationStatements: attempted.length,
						rowsAfterClose,
					}),
				);
				if (abandon)
					expect({ confirmationStatements: attempted.length, rowsAfterClose }).toEqual({
						confirmationStatements: 0,
						rowsAfterClose: 0,
					});
				else expect(attempted.length).toBe(1);
			} finally {
				letReplyGo.resolve();
				retainClaim?.();
				(await acquisition).release?.();
			}
		},
		20_000,
	);
}

// MySQL, through the store's own claim API: the acquire's try after an outage is a new claim of the session.
const mysqlUrl = LEASE_BACKENDS.find(({ adapter }) => adapter === "mysql")?.url;
it.skipIf(!mysqlUrl)(
	"an acquire tries again with a new claim after its attempt was given up on, and the try fails at once while that attempt holds the lease row (mysql)",
	async () => {
		await using db = await openLeaseDb("mysql", mysqlUrl ?? "");
		const id = "00000000-0000-4000-8000-000000000004";
		const file = `/probe/${id}.jsonl`;
		const locked = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		let trapped = false;
		let replied = false;
		// Locking reads of the lease row sent while the given-up attempt holds its lock, that attempt's own not counted.
		let lockedBehind = 0;
		// The claim's statements go where the store sends them: the claim's own reserved connection where the client
		// reserves one, as MySQL's does, and the driver's transaction otherwise. Both are read the same way.
		const intercept =
			(executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction["unsafe"] =>
			async (query, params) => {
				const lockingRead = query.includes(db.leaseTable) && /FOR UPDATE/i.test(query);
				if (lockingRead && trapped && !replied) lockedBehind++;
				const result = await executor.unsafe(query, params);
				if (lockingRead && !trapped) {
					trapped = true;
					locked.resolve();
					await reply.promise;
				}
				return result;
			};
		const store = await db.open({
			lease: STILL,
			wrap: client => ({
				options: client.options,
				unsafe: (query, params) => client.unsafe(query, params),
				end: () => client.end?.() ?? Promise.resolve(),
				reserve: client.reserve
					? async () => {
							const connection = await client.reserve!();
							return {
								unsafe: intercept(connection),
								release: () => connection.release(),
								close: () => connection.close(),
							};
						}
					: undefined,
				transaction: work => client.transaction(transaction => work({ unsafe: intercept(transaction) })),
			}),
		});
		const debug = spyOn(logger, "debug");
		// No `waitMs`: the first attempt's bound is the claim's lock bound and its reply's grace, and the acquire then
		// tries once more after an outage.
		const acquisition = store.acquireSessionClaim!(id, file).then(
			release => ({ release, error: null }),
			(error: Error) => ({ release: null, error }),
		);
		// Real MySQL locks and the store's own bounds are what this test runs: the sleeps only cap its waits.
		try {
			const observed = await Promise.race([
				locked.promise.then(() => true),
				acquisition.then(() => false),
				Bun.sleep(4_000).then(() => false),
			]);
			if (!observed) throw new Error("UNKNOWN: no locking read of the lease row was kept");
			const settled = await Promise.race([acquisition, Bun.sleep(20_000).then(() => null)]);
			// Two failed attempts log twice each (the claim's own start and the acquire): fewer means no second try.
			const failedLogs = debug.mock.calls.filter(
				([message, context]) =>
					message === "SqlSessionStorage could not claim a session" &&
					(context as { sessionId?: unknown } | undefined)?.sessionId === id,
			).length;
			console.info(
				JSON.stringify({ settled: settled ? (settled.error?.name ?? "held") : null, failedLogs, lockedBehind }),
			);
			if (!settled) throw new Error("UNKNOWN: the acquire did not settle");
			const outcome = settled.error ? "refused" : "held";
			if (outcome === "refused" && failedLogs < 3) {
				throw new Error(`UNKNOWN: the acquire did not try again (${failedLogs} failure logs)`);
			}
			// Refused at once, with no locking read sent behind the attempt the bound gave up on.
			expect({ outcome, lockedBehind }).toEqual({ outcome: "refused", lockedBehind: 0 });
		} finally {
			replied = true;
			reply.resolve();
			debug.mockRestore();
			(await acquisition).release?.();
		}
		// The attempt ends once its locking read answers: the session can be claimed again.
		await until(
			async () => {
				const release = await store.acquireSessionClaim!(id, file, { waitMs: 500 }).catch(() => null);
				release?.();
				return release !== null;
			},
			15_000,
			{ what: "the session to be claimed again after the attempt ended" },
		);
	},
	60_000,
);
