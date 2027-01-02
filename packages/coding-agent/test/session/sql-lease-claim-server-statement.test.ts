/**
 * A MySQL claim whose reply bound gives up while the server is still running one of the claim's statements, with
 * the lease row's lock held: closing the reserved connection ends nothing on the server (the server reads the
 * socket only once that statement ends), so the bound also kills the connection's server thread from another
 * connection, and reads the attempt's end from the process list. The statement here is a real `SELECT SLEEP(13)`
 * run on the claim's own connection after its INSERT, carrying the INSERT's own claim comment, so the row's lock
 * is held while it runs. A thread id that does not run the claim's statement is never killed: the wrong id
 * (`CONNECTION_ID()` answers one no connection holds) and another live connection's id. Where the attempt's end
 * cannot be confirmed, the store logs it with the session's id, and the caller's rejection says the lock may
 * still be held.
 *
 * Every statement of the attempt carries its comment, the COMMIT too: `commit held` holds the claim's real COMMIT
 * on the server (another connection's `FLUSH TABLES WITH READ LOCK`, taken after the INSERT, makes it wait for
 * the commit lock) past the bound, which must end it as it ends any statement of the attempt; `commit released`
 * is its control, which unlocks while the COMMIT waits, so the claim commits. `late statement` sends the claim's
 * statement to the server only after the store's first two process-list reads of the attempt answered, and lets
 * the bound's close go only once the server runs it (a statement sent before the close that starts on the server
 * after those reads): the end is read only after a kill, never from a read that came before the statement started.
 */
import { expect, it, spyOn } from "bun:test";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { FILE, HEADER, ID, mustObserve } from "./sql-lease-commit-gate";
import { openLeaseDb, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

const mysql = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
const UNCONFIRMED = "could not confirm that the server ended a claim attempt its bound gave up on";
const STILL_HELD = `the lease row lock of session ${ID} may still be held`;
/** A thread id no connection holds: MySQL's thread ids count up from 1. */
const WRONG_ID = 2147483647;

for (const mode of [
	"control",
	"running",
	"kill refused",
	"wrong thread",
	"other thread",
	"commit held",
	"commit released",
	"late statement",
] as const) {
	const name = {
		control: "control: a reserved claim commits, hands back its connection, and releases normally",
		running: "the bound ends a claim statement the server is still running, and the row's lock with it",
		"kill refused": "a kill of the claim's server thread that is refused is said with the session",
		"wrong thread": "a claim that read a thread id no connection holds kills nothing, and says the lock may be held",
		"other thread":
			"a claim that read another connection's thread id leaves that connection, and says the lock may be held",
		"commit held": "the bound ends a claim's COMMIT the server still holds, which carries the claim's comment",
		"commit released": "control: a claim's COMMIT the server held and then let go commits the lease",
		"late statement": "a claim statement that starts on the server after the store's first reads is still ended",
	}[mode];
	it.skipIf(!mysql?.url)(
		`mysql: ${name}`,
		async () => {
			await using db = await openLeaseDb("mysql", mysql?.url ?? "");
			const slow = mode !== "control" && mode !== "commit released";
			const commitHeld = mode === "commit held" || mode === "commit released";
			const late = mode === "late statement";
			const inserted = Promise.withResolvers<void>();
			// `commit held` and `commit released`: the connection that holds the global read lock.
			let lockHolder: SqlSessionStorageReservedConnection | undefined;
			let locked = false;
			// `late statement`: the store's process-list reads, the claim's held statement, and whether it was sent.
			let processListReads = 0;
			const sendLate = Promise.withResolvers<void>();
			const lateSent = Promise.withResolvers<void>();
			let forwarded = false;
			let lateStarted = false;
			let claimId: number | undefined;
			let closeCalled = false;
			let returnedToPool = false;
			let intercepted = false;
			let raw: SqlSessionStorageClient | undefined;
			let peer: SqlSessionStorageReservedConnection | undefined;
			// What the claim's own `CONNECTION_ID()` read answers, where the mode replaces it.
			let claimReads: number | undefined;
			const kills: string[] = [];
			// The store's KILL and its process-list reads, on the client or on the connection it reserves for them.
			const control = async (
				sql: string,
				send: () => Promise<SqlSessionStorageResult>,
			): Promise<SqlSessionStorageResult> => {
				if (/^\s*KILL\b/i.test(sql)) {
					kills.push(sql);
					if (mode === "kill refused") {
						throw Object.assign(new Error("Access denied: KILL refused"), { errno: 1095 });
					}
				}
				const result = await send();
				// The held statement goes once the store's first two reads of the attempt have answered.
				if (/\binformation_schema\.PROCESSLIST\b/i.test(sql) && ++processListReads >= 2) sendLate.resolve();
				return result;
			};
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
				raw = client;
				return {
					options: client.options,
					unsafe: (sql, values) => control(sql, () => client.unsafe(sql, values)),
					transaction: work => client.transaction(work),
					async reserve() {
						const connection = await client.reserve?.();
						if (!connection) throw new Error("UNKNOWN: no reserved connection");
						let isClaim = false;
						const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
							if (claimReads !== undefined && /^\s*SELECT CONNECTION_ID\(\) AS id\s*$/i.test(sql)) {
								const answer: SqlSessionStorageResult = [{ id: claimReads }];
								return answer;
							}
							// MariaDB wraps the claim's INSERT in `SET STATEMENT … FOR`, so the match is not anchored.
							if (!intercepted && /\bINSERT INTO\b/i.test(sql) && sql.includes(db.leaseTable)) {
								intercepted = true;
								isClaim = true;
								const [row] = (await connection.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{
									id: number;
								}>;
								claimId = Number(row?.id);
								const result = await connection.unsafe(sql, values);
								if (commitHeld) {
									// The claim's COMMIT, sent next, waits for the commit lock with the row's lock held.
									await lockHolder?.unsafe("FLUSH TABLES WITH READ LOCK");
									locked = true;
									inserted.resolve();
									return result;
								}
								// The server runs this with the INSERT's row lock held; the claim waits for it. It carries
								// the claim's own comment, as a statement of the attempt does.
								const comment = /\/\* omp-claim-[0-9a-f]+ \*\//.exec(sql)?.[0];
								const statement = `SELECT SLEEP(${slow ? 13 : 0})${comment === undefined ? "" : ` ${comment}`}`;
								inserted.resolve();
								if (late) {
									await sendLate.promise;
									forwarded = true;
									// A query goes to the server once something waits for it: `then` sends it now.
									const query = connection.unsafe(statement).then(() => undefined);
									// The close waits until the server runs the statement (or the store killed it): a
									// statement still in the driver when its connection closes is never sent.
									const until = performance.now() + 1_200;
									while (kills.length === 0 && performance.now() < until) {
										const [listed] = await db.sql(
											"SELECT INFO AS info FROM information_schema.PROCESSLIST WHERE ID = @1",
											[claimId],
										);
										if (/SLEEP\(13\)/.test(String(listed?.info))) break;
										await Bun.sleep(10);
									}
									lateStarted = kills.length > 0 || performance.now() < until;
									lateSent.resolve();
									await query;
									return result;
								}
								await connection.unsafe(statement);
								return result;
							}
							return control(sql, () => connection.unsafe(sql, values));
						};
						return {
							unsafe,
							async close() {
								if (isClaim) closeCalled = true;
								// The held statement left before the close did: the close waits until it is on the wire.
								if (isClaim && late) await lateSent.promise;
								return connection.close();
							},
							release() {
								if (isClaim) returnedToPool = true;
								return connection.release();
							},
						};
					},
				};
			};
			const storage = await db.open({ wrap, poolMax: SESSION_SQL_POOL_MAX });
			if (commitHeld) {
				lockHolder = await raw?.reserve?.();
				if (!lockHolder) throw new Error("UNKNOWN: no connection to hold the global read lock");
			}
			if (mode === "wrong thread") claimReads = WRONG_ID;
			if (mode === "other thread") {
				peer = await raw?.reserve?.();
				if (!peer) throw new Error("UNKNOWN: no peer connection");
				const [row] = (await peer.unsafe("SELECT CONNECTION_ID() AS id")) as Array<{ id: number }>;
				claimReads = Number(row?.id);
				if (!Number.isSafeInteger(claimReads) || claimReads <= 0) throw new Error("UNKNOWN: no peer thread id");
			}
			const warnings = spyOn(logger, "warn");
			const closeLease = storage.claimSession?.(ID, FILE);
			if (!closeLease) throw new Error("UNKNOWN: no optimistic claim");
			const write = storage.writeText(FILE, HEADER).then(
				() => "written",
				(error: Error) => error.message,
			);
			try {
				await mustObserve(inserted.promise, "a server-acknowledged INSERT before COMMIT");
				if (!claimId) throw new Error("UNKNOWN: claim did not return a server connection ID");
				if (claimReads !== undefined && claimReads === claimId)
					throw new Error("UNKNOWN: the replaced id is the claim's");
				const serverQuery = async () =>
					(await db.sql("SELECT INFO AS info FROM information_schema.PROCESSLIST WHERE ID = @1", [claimId]))[0]
						?.info;
				// What the claim's thread runs that holds the row's lock: its COMMIT, or the claim-commented SLEEP.
				const holding = commitHeld ? /^COMMIT\b/i : /SLEEP\(13\)/;
				if (commitHeld) {
					const until = performance.now() + 1_200;
					while (!holding.test(String(await serverQuery()))) {
						if (performance.now() >= until)
							throw new Error("UNKNOWN: the claim's COMMIT never waited on the server");
						await Bun.sleep(20);
					}
					console.log("SERVER-STATEMENT commit waiting", JSON.stringify({ info: String(await serverQuery()) }));
				}
				if (mode === "commit released") {
					await lockHolder?.unsafe("UNLOCK TABLES");
					locked = false;
				}
				if (!slow) {
					expect(await write).toBe("written");
					expect(await db.leases(ID)).toHaveLength(1);
					expect({ closeCalled, returnedToPool, killed: kills }).toEqual({
						closeCalled: false,
						returnedToPool: true,
						killed: [],
					});
					return;
				}
				if (!commitHeld && !late) {
					const until = performance.now() + 1_200;
					while (!String(await serverQuery()).includes("SLEEP(13)")) {
						if (performance.now() >= until)
							throw new Error("UNKNOWN: no server-side query held the reserved transaction");
						await Bun.sleep(20);
					}
				}
				// A locking read waits for the global read lock as well: under it, the row's lock is read after the unlock.
				if (!commitHeld) {
					let lockBlocked = false;
					try {
						await db.sql(`SELECT holder FROM ${db.leaseTable} WHERE session_id = @1 FOR UPDATE NOWAIT`, [ID]);
					} catch (error) {
						if (!/lock|3572|1205/i.test(String(error))) throw error;
						lockBlocked = true;
					}
					expect(lockBlocked, "UNKNOWN: the independent connection never saw the uncommitted row lock").toBe(true);
				}
				const rejection = await write;
				expect(rejection).toContain("did not answer within its bound");
				let serverStillRunning: boolean;
				if (late) {
					if (!forwarded) throw new Error("UNKNOWN: the held claim statement was never sent");
					if (!lateStarted) throw new Error("UNKNOWN: the held claim statement never ran on the server");
					// Read once the statement has had time to start: one that runs is listed for its 13 s.
					await Bun.sleep(1_000);
					serverStillRunning = holding.test(String(await serverQuery()));
				} else {
					const untilClosed = performance.now() + 1_200;
					serverStillRunning = holding.test(String(await serverQuery()));
					while (serverStillRunning && performance.now() < untilClosed) {
						await Bun.sleep(30);
						serverStillRunning = holding.test(String(await serverQuery()));
					}
				}
				if (locked) {
					await lockHolder?.unsafe("UNLOCK TABLES");
					locked = false;
				}
				let peerCanLock = false;
				try {
					const rows = await db.sql(
						`SELECT holder FROM ${db.leaseTable} WHERE session_id = @1 FOR UPDATE NOWAIT`,
						[ID],
					);
					peerCanLock = rows.length === 0;
				} catch (error) {
					if (!/lock|3572|1205/i.test(String(error))) throw error;
				}
				const said = warnings.mock.calls.some(
					([message, fields]) =>
						String(message).includes(UNCONFIRMED) &&
						String(message).includes("lock may still be held") &&
						(fields as { sessionId?: string } | undefined)?.sessionId === ID,
				);
				const peerAlive = peer
					? await peer.unsafe("SELECT 1 AS one").then(
							() => true,
							() => false,
						)
					: undefined;
				const report = {
					closeCalled,
					returnedToPool,
					serverStillRunning,
					peerCanLock,
					said,
					told: rejection.includes(STILL_HELD),
					killed: kills.map(sql => sql.replace(String(claimId), "<claim>").replace(String(claimReads), "<read>")),
					peerAlive,
				};
				console.log("SERVER-STATEMENT", JSON.stringify({ mode, ...report }));
				if (mode === "running" || mode === "commit held" || mode === "late statement") {
					expect(report).toEqual({
						closeCalled: true,
						returnedToPool: false,
						serverStillRunning: false,
						peerCanLock: true,
						said: false,
						told: false,
						killed: ["KILL CONNECTION <claim>"],
						peerAlive: undefined,
					});
				} else if (mode === "kill refused") {
					// Nothing ended the statement: the lock is still held, and the store and the rejection say so.
					expect({ serverStillRunning, peerCanLock, said, told: report.told, killed: report.killed }).toEqual({
						serverStillRunning: true,
						peerCanLock: false,
						said: true,
						told: true,
						killed: ["KILL CONNECTION <claim>"],
					});
				} else {
					// The id the claim read runs no statement of the claim: nothing is killed, and the statement
					// the claim left runs on with the lock held, which the store and the rejection say.
					expect({
						serverStillRunning,
						peerCanLock,
						said,
						told: report.told,
						killed: report.killed,
						peerAlive,
					}).toEqual({
						serverStillRunning: true,
						peerCanLock: false,
						said: true,
						told: true,
						killed: [],
						peerAlive: mode === "other thread" ? true : undefined,
					});
				}
			} finally {
				if (locked) await lockHolder?.unsafe("UNLOCK TABLES").catch(() => undefined);
				sendLate.resolve();
				closeLease();
				await write;
				if (claimId) await db.sql(`KILL ${claimId}`).catch(() => undefined);
				await peer?.release();
				await lockHolder?.release();
				await storage.drain();
				warnings.mockRestore();
			}
			expect(await db.leases(ID)).toEqual([]);
		},
		40_000,
	);
}
