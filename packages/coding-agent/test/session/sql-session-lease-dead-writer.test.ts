/**
 * On PostgreSQL a process that dies during an append can leave its write open on the server.
 * The fence's locks stop every claim, however stale the dead holder's heartbeat.
 * The idle timeout frees those locks so a restarted process can claim the session within
 * its open's wait. A live holder keeps the session when the server ends its stalled append,
 * and the append's retry on a fresh, fenced connection lands it once; so it does behind a relay
 * that, as PgBouncer does, passes on the server's FATAL and then sends its own 08P01.
 */
import { describe, expect, it } from "bun:test";
import * as net from "node:net";
import * as path from "node:path";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { openTestStoreClient } from "../helpers/sql-session-storage";
import {
	DB_NOW,
	cliDatabase,
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	POSTGRES_TRANSACTION_POOLER,
	reserveWrapped,
	ROW_LEASE_BACKENDS,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: a lease expires on the database clock and the server ends an
// idle transaction on its own timer, which no fake timer reaches.

const ID = "01a1f000-0000-7000-8000-000000000d01";
const SHORT = { expiryMs: 3000, heartbeatMs: 500 };
const STALL_LEASE = { expiryMs: 6000, heartbeatMs: 1000 };
/** An open's wait under {@link SHORT}, as `SESSION_OPEN_CLAIM_WAIT_MS` is one expiry and 5 s. */
const OPEN_WAIT_MS = SHORT.expiryMs + 5000;
const GONE = "the holder's process is gone";

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-12-20T13-09-46-000Z_${ID}.jsonl`);
}

/** The append combines the opening and held-writer fence in its first round trip. */
function appendFence(db: LeaseDb): RegExp {
	return new RegExp(
		`^BEGIN .*FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder = .* FOR (?:KEY )?SHARE`,
	);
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

/** The release claimant takes the blocking session advisory lock before its stale-or-own upsert. */
async function claimAsLegacy(db: LeaseDb, expiryMs: number): Promise<boolean> {
	await using client = new SQL(db.dsn, { max: 1, connection: { application_name: db.leaseTable } });
	return client.begin(async transaction => {
		const table = `"public".${db.leaseTable}`;
		const now = DB_NOW.postgres;
		await transaction.unsafe("SET LOCAL lock_timeout = 6000");
		await transaction.unsafe(
			"SELECT pg_catalog.pg_advisory_xact_lock(7302512, pg_catalog.hashtext(pg_catalog.textcat($1, $2)))",
			[`${table}:`, ID],
		);
		const rows = await transaction.unsafe(
			`INSERT INTO ${table} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
				`VALUES ($1, $2, $3, $4, ${now}, ${now}) ON CONFLICT (session_id) DO UPDATE ` +
				"SET holder = excluded.holder, host = excluded.host, pid = excluded.pid, " +
				`acquired_at = CASE WHEN ${table}.holder = excluded.holder THEN ${table}.acquired_at ` +
				"ELSE excluded.acquired_at END, heartbeat_at = excluded.heartbeat_at " +
				`WHERE (${table}.heartbeat_at < ${now} - $5 OR ${table}.heartbeat_at > ${now} + $5) ` +
				`OR ${table}.holder = excluded.holder RETURNING holder`,
			[ID, crypto.randomUUID().replaceAll("-", ""), "legacy", process.pid, expiryMs],
		);
		return rows.length > 0;
	});
}

async function claimBlockedByRoot(db: LeaseDb): Promise<boolean> {
	return (
		(
			await db.sql(
				"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' " +
					"AND (query LIKE 'SELECT pg_catalog.pg_advisory_xact_lock(%' OR " +
					"(query LIKE 'INSERT INTO %' AND query LIKE '%RETURNING holder')) " +
					"AND (application_name = @1 OR pg_catalog.strpos(query, @1) > 0)",
				[db.leaseTable],
			)
		).length > 0
	);
}

async function withContentLock(
	db: LeaseDb,
	file: string,
	run: (pid: number, unlock: () => Promise<void>) => Promise<void>,
): Promise<void> {
	await using locker = new SQL(db.dsn, { max: 1 });
	const locked = Promise.withResolvers<number>();
	const release = Promise.withResolvers<void>();
	const held = locker.begin(async tx => {
		const [row] = (await tx.unsafe(`SELECT pg_backend_pid() AS pid FROM ${db.table} WHERE path = $1 FOR UPDATE`, [
			file,
		])) as Array<{ pid: number }>;
		if (!row) throw new Error("the append's content row does not exist");
		locked.resolve(row.pid);
		await release.promise;
	});
	held.catch((err: unknown) => locked.reject(err));
	const unlock = async () => {
		release.resolve();
		await held;
	};
	try {
		await run(await locked.promise, unlock);
	} finally {
		await unlock();
	}
}

function waitForContentLock(db: LeaseDb, lockerPid: number, written: Promise<unknown>): Promise<void> {
	return waitForAppend(
		until(
			async () =>
				(
					await db.sql(
						"SELECT 1 FROM pg_catalog.pg_stat_activity WHERE query LIKE 'WITH size AS MATERIALIZED%' " +
							"AND pg_catalog.strpos(query, @1) > 0 AND @2 = ANY(pg_catalog.pg_blocking_pids(pid))",
						[db.table, lockerPid],
					)
				).length === 1,
			5000,
			{ what: "the server to block the append on the fixture's content row" },
		),
		written,
		"the content row lock",
	);
}

async function waitForAppend(reached: Promise<void>, written: Promise<unknown>, step: string): Promise<void> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error(`the append did not reach ${step}`)), 5000);
	try {
		await Promise.race([
			reached,
			written.then(result => {
				throw new Error(`the append completed before reaching ${step}`, { cause: result });
			}),
			deadline.promise,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** An ErrorResponse of severity FATAL, as a server or pooler sends it. */
function fatalResponse(sqlstate: string, text: string): Buffer {
	const body = Buffer.from(`SFATAL\0VFATAL\0C${sqlstate}\0M${text}\0\0`);
	const head = Buffer.alloc(5);
	head.write("E", 0);
	head.writeInt32BE(body.length + 4, 1);
	return Buffer.concat([head, body]);
}

/** What PgBouncer 1.22 and later sends a client after its server connection ends mid-transaction (server.c). */
const POOLER_SERVER_ENDED = fatalResponse("08P01", "server conn crashed?");

/** Whether the backend message `message` is an ErrorResponse of severity FATAL. */
function isFatal(message: Buffer): boolean {
	return message[0] === 0x45 && message.subarray(5).toString("latin1").split("\0").includes("SFATAL");
}

/**
 * A TCP relay to the PostgreSQL server `url` names that passes every byte through, and after a FATAL from the server
 * sends the client one more FATAL, PgBouncer's 08P01, then closes: the wire a client behind PgBouncer in
 * transaction mode reads when the server ends the transaction it waits in. It gives `url` with the relay's address and
 * `sslmode=disable`: it reads the server's messages, so the server must take a connection without TLS.
 */
async function poolerRelay(url: string): Promise<{ url: string } & AsyncDisposable> {
	const upstream = new URL(url);
	const sockets = new Set<net.Socket>();
	const listener = net.createServer(client => {
		const server = net.connect({ host: upstream.hostname, port: Number(upstream.port || 5432) });
		for (const socket of [client, server]) {
			sockets.add(socket);
			socket.on("error", () => undefined);
			socket.on("close", () => {
				sockets.delete(socket);
				client.destroy();
				server.destroy();
			});
		}
		client.pipe(server);
		let pending = Buffer.alloc(0);
		server.on("data", (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk]);
			while (pending.length >= 5 && pending.length >= 1 + pending.readInt32BE(1)) {
				const message = pending.subarray(0, 1 + pending.readInt32BE(1));
				pending = pending.subarray(message.length);
				client.write(message);
				if (isFatal(message)) {
					server.destroy();
					client.end(POOLER_SERVER_ENDED);
					return;
				}
			}
		});
	});
	const listening = Promise.withResolvers<void>();
	listener.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const relayed = new URL(url);
	relayed.host = `127.0.0.1:${(listener.address() as net.AddressInfo).port}`;
	relayed.searchParams.set("sslmode", "disable");
	return {
		url: relayed.href,
		async [Symbol.asyncDispose]() {
			for (const socket of sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			listener.close(() => closed.resolve());
			await closed.promise;
		},
	};
}

/** A client whose process dies part-way through a write (see {@link dyingClient}). */
interface DyingClient {
	readonly client: SqlSessionStorageClient;
	/** Resolves when the process stops sending statements and receiving answers. */
	readonly died: Promise<void>;
	/** Simulate losing a process regardless of which statement is in flight. */
	die(): void;
	/** Stop new heartbeat updates and wait for already-sent updates to answer. */
	stopHeartbeats(): Promise<void>;
	/** End every wait with an error, and fail every later call at once, so the test can close the store. */
	bury(): void;
}

/**
 * A dead client stops sending statements and receiving answers, but its connections stay open. An
 * optional match kills it as soon as that statement answers; `die()` can also stop it mid-statement.
 */
function dyingClient(client: SqlSessionStorageClient, fence?: RegExp): DyingClient {
	let dead = false;
	let buried = false;
	const died = Promise.withResolvers<void>();
	const graves: Array<(error: Error) => void> = [];
	const updates = new Set<Promise<SqlSessionStorageResult>>();
	let stopBeating = false;
	const die = () => {
		dead = true;
		died.resolve();
	};
	const hang = <T>(): Promise<T> => {
		if (buried) return Promise.reject(new Error(GONE));
		const grave = Promise.withResolvers<T>();
		graves.push(grave.reject);
		return grave.promise;
	};
	const dying = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (dead) return hang();
			const heartbeat = query.includes(" SET heartbeat_at = ");
			if (heartbeat && stopBeating) throw new Error("heartbeat stopped by the test");
			const answer = executor.unsafe(query, values);
			if (heartbeat) updates.add(answer);
			try {
				const result = await answer;
				if (dead) return hang();
				if (fence?.test(query)) die();
				return result;
			} finally {
				if (heartbeat) updates.delete(answer);
			}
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
		die,
		async stopHeartbeats() {
			stopBeating = true;
			await Promise.allSettled(updates);
		},
		bury() {
			buried = true;
			for (const reject of graves.splice(0)) reject(new Error(GONE));
		},
	};
}

interface ObservedAppendAttempts {
	armed: boolean;
	fencedConnections: number;
	idleEnds: number;
	endedClosed: number;
	endedReleased: number;
	freshCommitted: number;
	freshReleased: number;
}

interface ObservedAppendClient {
	readonly client: SqlSessionStorageClient;
	readonly observed: ObservedAppendAttempts;
}

function observeAppendAttempts(client: SqlSessionStorageClient, fence: RegExp): ObservedAppendClient {
	const reserve = client.reserve?.bind(client);
	if (!reserve) throw new Error("PostgreSQL test clients must support reserve()");
	const observed: ObservedAppendAttempts = {
		armed: false,
		fencedConnections: 0,
		idleEnds: 0,
		endedClosed: 0,
		endedReleased: 0,
		freshCommitted: 0,
		freshReleased: 0,
	};
	return {
		observed,
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(callback),
			end: () => client.end?.() ?? Promise.resolve(),
			async reserve() {
				const connection = await reserve();
				let isAppend = false;
				let gotIdleEnd = false;
				let committed = false;
				return {
					async unsafe(query, values) {
						// Heartbeats share this client and can fail during the stall: only the append's fenced
						// opening marks a connection as the append's.
						if (observed.armed && !isAppend && fence.test(query)) {
							isAppend = true;
							observed.fencedConnections++;
						}
						try {
							const answer = await connection.unsafe(query, values);
							if (isAppend && !gotIdleEnd && query.trim() === "COMMIT" && answer.command === "COMMIT") {
								committed = true;
								observed.freshCommitted++;
							}
							return answer;
						} catch (err) {
							if (isAppend && err instanceof Error && "errno" in err && err.errno === "25P03") {
								gotIdleEnd = true;
								observed.idleEnds++;
							}
							throw err;
						}
					},
					release() {
						if (isAppend) {
							if (gotIdleEnd) observed.endedReleased++;
							else if (committed) observed.freshReleased++;
						}
						return connection.release();
					},
					close() {
						if (isAppend && gotIdleEnd) observed.endedClosed++;
						return connection.close();
					},
				};
			},
		},
	};
}

/**
 * A live holder keeps its lease when the server ends its stalled append, and the append runs once more on a new,
 * fenced connection. The holder's store opens on `holderDsn` (a relay's) when given.
 */
async function keepsLeaseWhenServerEndsStalledAppend(
	adapter: LeaseDb["adapter"],
	url: string,
	holderDsn?: string,
): Promise<void> {
	await using db = await openLeaseDb(adapter, url);
	const lease = STALL_LEASE;
	const fence = appendFence(db);
	let gate: GatedClient | undefined;
	let observed: ObservedAppendAttempts | undefined;
	const holder = await db.open({
		lease,
		dsn: holderDsn,
		wrap: client => {
			gate = gatedClient(client, fence);
			const watched = observeAppendAttempts(gate.client, fence);
			observed = watched.observed;
			return watched.client;
		},
	});
	if (!gate || !observed) throw new Error("the holder's client was not wrapped");
	const claimant = await db.open({ lease, load: false });
	const file = sessionFile(db);
	const release = await holder.acquireSessionClaim?.(ID, file);
	expect(typeof release).toBe("function");
	await holder.writeText(file, transcript(ID, "seed for the stalled append"));
	const [before] = await db.leases(ID);
	observed.armed = true;
	gate.close();
	const written = append(holder, file, "stalled append").then(
		() => null,
		(err: unknown) => err,
	);
	try {
		await waitForAppend(gate.paused(), written, "the lease fence");
		const taken = claimant.acquireSessionClaim?.(ID, file, { waitMs: 8000 });
		await Bun.sleep(6000);
		gate.open();
		const outcome = await written;
		observed.armed = false;
		const claim = await taken;
		claim?.();
		const [after] = await db.leases(ID);
		expect({
			idleEnds: observed.idleEnds,
			endedClosed: observed.endedClosed,
			endedReleased: observed.endedReleased,
		}).toEqual({ idleEnds: 1, endedClosed: 1, endedReleased: 0 });
		expect({
			claim,
			outcome,
			holderKept: after?.holder === before?.holder && (after?.ageMs ?? Infinity) < lease.expiryMs,
			fencedConnections: observed.fencedConnections,
			freshCommitted: observed.freshCommitted,
			freshReleased: observed.freshReleased,
		}).toEqual({
			claim: null,
			outcome: null,
			holderKept: true,
			fencedConnections: 2,
			freshCommitted: 1,
			freshReleased: 1,
		});
		await append(holder, file, "later append");
		const row = await db.row(file);
		const records = Bun.JSONL.parse(row?.content ?? "") as Array<{ type?: string; id?: string }>;
		expect(records.map(record => ({ type: record.type, id: record.id }))).toEqual([
			{ type: "session", id: ID },
			{ type: "message", id: "m1" },
			{ type: "message", id: "stalled append" },
			{ type: "message", id: "later append" },
		]);
	} finally {
		gate.open();
		await written;
		release?.();
	}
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
				// The aging UPDATE also waits for any heartbeat transaction that has answered but not committed.
				await dying.stopHeartbeats();
				await db.ageLease(ID, SHORT.expiryMs + 1);
				written = append(holder, file, "lost append").catch((err: unknown) => err);
				await waitForAppend(dying.died, written, "the lease fence");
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
			await keepsLeaseWhenServerEndsStalledAppend(adapter, url ?? "");
		}, 60_000);

		it.skipIf(POSTGRES_TRANSACTION_POOLER || /[?&]sslmode=(?:require|verify)/.test(url ?? ""))(
			"keeps a live holder's lease when the server ends its stalled append behind a pooler that adds its own FATAL",
			async () => {
				await using relay = await poolerRelay(url ?? "");
				await keepsLeaseWhenServerEndsStalledAppend(adapter, url ?? "", relay.url);
			},
			60_000,
		);

		it("commits a child transcript while a contender waits behind the root append's fence", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const child = path.join(file.slice(0, -".jsonl".length), "child.jsonl");
			const data = transcript("01a1f000-0000-7000-8000-000000000d02", "child write under the root lease");
			const lease = { expiryMs: 12_000, heartbeatMs: 1000 };
			let refusedLock = false;
			const contender = await db.open({
				lease,
				load: false,
				wrap: client => ({
					options: client.options,
					unsafe: (query, values) => client.unsafe(query, values),
					transaction: callback => client.transaction(callback),
					...reserveWrapped(client, connection => ({
						async unsafe(query, values) {
							const result = await connection.unsafe(query, values);
							if (query.startsWith("SELECT pg_catalog.pg_try_advisory_xact_lock(")) {
								refusedLock ||= (result[0] as { locked: boolean } | undefined)?.locked === false;
							}
							return result;
						},
					})),
				}),
			});
			let gate: GatedClient | undefined;
			const holder = await db.open({
				lease,
				wrap: client => {
					gate = gatedClient(client, appendFence(db));
					return gate.client;
				},
			});
			if (!gate) throw new Error("the holder's client was not wrapped");
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await holder.writeText(file, transcript(ID, "root before the append"));
			const [before] = await db.sql(`SELECT holder, heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
			gate.close();
			const rootWrite = append(holder, file, "root after the gate").then(
				() => null,
				(err: unknown) => err,
			);
			let taking: Promise<(() => void) | null> | undefined;
			try {
				await waitForAppend(gate.paused(), rootWrite, "the root lease fence");
				taking = contender.acquireSessionClaim?.(ID, file, { waitMs: 4000 });
				taking?.catch(() => undefined);
				// A claimant can be refused by the advisory lock or wait on the lease row.
				await until(() => refusedLock || claimBlockedByRoot(db), 3000, {
					what: "the contender to reach the root's held lock",
				});
				await holder.writeText(child, data);
				expect((await db.row(child))?.content).toBe(data);
				expect(holder.sessionClaimLost?.(ID)).toBe(false);
				expect(await taking).toBeNull();
				const [after] = await db.sql(`SELECT holder, heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [
					ID,
				]);
				expect(after?.holder).toBe(before?.holder);
				gate.open();
				expect(await rootWrite).toBeNull();
				await until(
					async () => {
						const [beat] = await db.sql(`SELECT heartbeat_at FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
						return Number(beat?.heartbeat_at) > Number(before?.heartbeat_at);
					},
					3000,
					{ what: "the holder to renew after the root append" },
				);
			} finally {
				gate.open();
				await rootWrite;
				(await taking?.catch(() => undefined))?.();
				release?.();
			}
			expect(await rootWrite).toBeNull();
		}, 60_000);

		it("commits a child transcript while a legacy claimant waits behind the root append", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const child = path.join(file.slice(0, -".jsonl".length), "child.jsonl");
			const data = transcript("01a1f000-0000-7000-8000-000000000d02", "child during a legacy claim");
			const lease = { expiryMs: 12_000, heartbeatMs: 1000 };
			let gate: GatedClient | undefined;
			const holder = await db.open({
				lease,
				wrap: client => {
					gate = gatedClient(client, appendFence(db));
					return gate.client;
				},
			});
			if (!gate) throw new Error("the holder's client was not wrapped");
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			await holder.writeText(file, transcript(ID, "root before the append"));
			const [before] = await db.leases(ID);
			gate.close();
			const rootWrite = append(holder, file, "root after the gate").then(
				() => null,
				(err: unknown) => err,
			);
			let taking: Promise<boolean> | undefined;
			try {
				await waitForAppend(gate.paused(), rootWrite, "the root lease fence");
				taking = claimAsLegacy(db, lease.expiryMs);
				taking.catch(() => undefined);
				await until(() => claimBlockedByRoot(db), 3000, { what: "the legacy claimant to wait on the root" });
				await holder.writeText(child, data);
				expect((await db.row(child))?.content).toBe(data);
				expect(holder.sessionClaimLost?.(ID)).toBe(false);
				gate.open();
				expect(await rootWrite).toBeNull();
				expect(await taking).toBe(false);
				const [after] = await db.leases(ID);
				expect(after?.holder).toBe(before?.holder);
				expect((after?.ageMs ?? Infinity) < lease.expiryMs).toBe(true);
			} finally {
				gate.open();
				await rootWrite;
				await taking?.catch(() => undefined);
				release?.();
			}
		}, 60_000);

		it("reclaims the session after a dead writer's blocked append finishes and goes idle", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db);
			const restarted = await db.open({ lease: STALL_LEASE, load: false });
			let dying: DyingClient | undefined;
			const holder = await db.open({
				lease: STALL_LEASE,
				wrap: client => {
					dying = dyingClient(client);
					return dying.client;
				},
			});
			if (!dying) throw new Error("the holder's client was not wrapped");
			const doomed = dying;
			expect(await holder.acquireSessionClaim?.(ID, file)).toBeFunction();
			await holder.writeText(file, transcript(ID, "seed for the dead blocked writer"));
			const [before] = await db.leases(ID);
			await withContentLock(db, file, async (pid, unlock) => {
				const written = append(holder, file, "lost behind the content lock").catch((err: unknown) => err);
				try {
					await waitForContentLock(db, pid, written);
					doomed.die();
					const waitMs = STALL_LEASE.expiryMs + 5000;
					const started = performance.now();
					const taking = restarted.acquireSessionClaim?.(ID, file, { waitMs });
					taking?.catch(() => undefined);
					await Bun.sleep(3000);
					await unlock();
					const claim = await taking;
					const [after] = await db.leases(ID);
					expect({
						taken: typeof claim,
						withinWait: performance.now() - started < waitMs,
						newHolder: after !== undefined && after.holder !== before?.holder,
					}).toEqual({ taken: "function", withinWait: true, newHolder: true });
					expect((await db.row(file))?.content).not.toContain("lost behind the content lock");
					claim?.();
				} finally {
					doomed.bury();
					await unlock();
					await written;
				}
			});
		}, 60_000);

		it("opens and writes when the lease interval exceeds PostgreSQL's maximum idle timeout", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const holder = await db.open({ lease: { expiryMs: 30 * 24 * 3600 * 1000, heartbeatMs: 10_000 } });
			const file = sessionFile(db);
			const release = await holder.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			const data = transcript(ID, "stored with a 30-day lease");
			await holder.writeText(file, data);
			expect((await db.row(file))?.content).toBe(data);
			release?.();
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
				await using connections = new AsyncDisposableStack();
				const newer = connections.adopt(openTestStoreClient(database.dsn), client => client.end());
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
