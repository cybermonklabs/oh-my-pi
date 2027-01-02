/**
 * Each claim attempt the reply bound gives up on has the row it may have committed deleted once that attempt ended,
 * by a delete that names the attempt's claim: none while an attempt is still in flight (a delete then would run
 * beside it, and could queue behind its lock), also where the claim was released before the bound gave up on its
 * attempt, and one for each claim.
 *
 * MySQL, where a claim runs on a connection of its own. The wrapper holds each trapped claim's COMMIT reply after the
 * server answered it, so the row is committed while the attempt is still in flight.
 *
 * - Two claims: attempt 1 is given up on and its claim released; the store claims the session again before attempt 1
 *   ended. That is a new claim, with a token of its own: attempt 1's late delete names attempt 1's token and leaves
 *   the new claim's row. Attempt 2, the new claim's, is trapped too, and the claim is released while attempt 2 is
 *   held and before the bound gave up on it. Once attempt 2 ended and the store drained, each token was named by one
 *   delete, none but attempt 1's went out while attempt 2 was held, no row is left and a peer acquires the session.
 *   The tokens are read from the row while each attempt's reply is held, where the lease table has the column.
 * - One claim (control: passes where a release deletes by holder alone): attempt 1 is given up on and ends, then the
 *   claim's next attempt fails before its write of the lease row, so the row is still attempt 1's. The claim's
 *   release deletes it: no row is left and a peer acquires the session.
 * - Revived claim (control at a base that deletes by holder alone): attempt 1 is given up on, the claim is released
 *   and taken again in the same turn, then released again while attempt 1 is in flight and a write of the claim is
 *   held (the release waits for it). Attempt 1 ends while the claim still holds the session, so its late delete
 *   leaves the row to the claim and sends nothing; the claim's release, once the write landed, is then the row's
 *   only delete: no row is left and a peer acquires the session.
 */
import { expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	type GatedClient,
	gatedClient,
	LEASE_BACKENDS,
	openLeaseDb,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

const mysqlUrl = LEASE_BACKENDS.find(({ adapter }) => adapter === "mysql")?.url;
const ID = Bun.randomUUIDv7();
const FILE = `/sessions/probe/2026-12-31T01-00-00-000Z_${ID}.jsonl`;
const HEADER = `${JSON.stringify({ type: "session", id: ID })}\n`;
const GAVE_UP = "did not answer within its bound";
const RETRY_ID = Bun.randomUUIDv7();
const RETRY_FILE = `/sessions/probe/2026-12-31T01-00-00-000Z_${RETRY_ID}.jsonl`;
const RETRY_HEADER = `${JSON.stringify({ type: "session", id: RETRY_ID })}\n`;
const INJECTED = "injected: the lease row write failed before it was sent";
const REVIVED_ID = Bun.randomUUIDv7();
const REVIVED_FILE = `/sessions/probe/2026-12-31T01-00-00-000Z_${REVIVED_ID}.jsonl`;
const REVIVED_HEADER = `${JSON.stringify({ type: "session", id: REVIVED_ID })}\n`;
/** A blob row's insert (not start-up's privilege probe, `INSERT … SELECT … WHERE 1 = 0`). */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;

/** One held claim COMMIT: sent, answered by the server, let go by `gate`, and how it ended on the server. */
interface HeldCommit {
	sent: PromiseWithResolvers<void>;
	committed: PromiseWithResolvers<void>;
	gate: PromiseWithResolvers<void>;
	landed: PromiseWithResolvers<"committed" | "rolled back">;
}

function heldCommit(): HeldCommit {
	return {
		sent: Promise.withResolvers<void>(),
		committed: Promise.withResolvers<void>(),
		gate: Promise.withResolvers<void>(),
		landed: Promise.withResolvers<"committed" | "rolled back">(),
	};
}

/** `promise`, or an UNKNOWN failure naming `what` when it does not settle within 9 s. */
async function observe<T>(promise: Promise<T>, what: string): Promise<T> {
	const settled = await Promise.race([promise.then(value => ({ value })), Bun.sleep(9_000).then(() => undefined)]);
	if (!settled) throw new Error(`UNKNOWN: ${what} was not observed`);
	return settled.value;
}

/**
 * A claim's write of the lease row: an insert where there is no row (MariaDB's bounds its own lock wait with SET
 * STATEMENT), or an update of this store's own row (a later attempt may find an earlier attempt's row).
 */
function claimWriteOf(leaseTable: string): RegExp {
	return new RegExp(`^\\s*(?:SET STATEMENT .+? FOR )?(?:INSERT INTO|UPDATE) \`?${leaseTable}\\b`, "i");
}

/** A write's outcome as text. */
function outcomeOf(write: Promise<unknown>): Promise<string> {
	return write.then(
		() => "written",
		(error: Error) => `refused: ${error.message}`,
	);
}

it.skipIf(!mysqlUrl)(
	"mysql: each claim's row an attempt given up on committed is deleted once it ended, also when released before the give-up",
	async () => {
		await using db = await openLeaseDb("mysql", mysqlUrl ?? "");
		const traps = [heldCommit(), heldCommit()];
		// The trap the next claim COMMIT springs, if any.
		let armed: HeldCommit | undefined = traps[0];
		let phase = "attempt 1 held";
		// Each lease-table DELETE the owner sent: the phase it was sent in, and the claim token it names, if any.
		const deletes: Array<{ phase: string; token: string | undefined }> = [];
		const countDelete = (sql: string, values: unknown[] | undefined) => {
			if (!/^\s*DELETE FROM/i.test(sql) || !sql.includes(db.leaseTable)) return;
			deletes.push({ phase, token: /\bclaim_token = \?/i.test(sql) ? String(values?.at(-1)) : undefined });
		};
		// The claim token of the session's row, read while an attempt's COMMIT reply is held; none where the lease
		// table has no claim token column (a build before it), and a read that fails there fails the test.
		let hasColumn: boolean | undefined;
		const rowToken = async (): Promise<string | undefined> => {
			hasColumn ??= await db.sql(`SELECT claim_token FROM ${db.leaseTable} WHERE 1 = 0`).then(
				() => true,
				() => false,
			);
			if (!hasColumn) return undefined;
			const [row] = (await db.sql(`SELECT claim_token FROM ${db.leaseTable} WHERE session_id = @1`, [ID])) as Array<{
				claim_token: string | null;
			}>;
			return row?.claim_token ?? undefined;
		};
		const claimWrite = claimWriteOf(db.leaseTable);
		const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (sql, values) => client.unsafe(sql, values),
			end: () => client.end?.() ?? Promise.resolve(),
			transaction: work =>
				client.transaction(transaction =>
					work({
						unsafe(sql, values) {
							countDelete(sql, values);
							return transaction.unsafe(sql, values);
						},
					}),
				),
			async reserve() {
				const connection = await client.reserve?.();
				if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
				let claimTx = false;
				const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
					countDelete(sql, values);
					claimTx ||= claimWrite.test(sql);
					const held = claimTx && /^COMMIT\b/.test(sql) ? armed : undefined;
					if (held) {
						armed = undefined;
						held.sent.resolve();
					}
					try {
						const result = await connection.unsafe(sql, values);
						if (held) {
							// The server answered the COMMIT: the row is there and the attempt is still in flight.
							held.committed.resolve();
							await held.gate.promise;
							held.landed.resolve("committed");
						}
						return result;
					} catch (error) {
						held?.landed.resolve("rolled back");
						throw error;
					}
				};
				return { unsafe, release: () => connection.release(), close: () => connection.close() };
			},
		});
		const owner = await db.open({ wrap, lease: STILL });
		const peer = await db.open({ lease: STILL });
		const claimed = owner.claimSession?.(ID, FILE);
		if (typeof claimed !== "function") throw new Error("UNKNOWN: the first claim was not registered");
		let release1: (() => void) | undefined = claimed;
		let release2: (() => void) | undefined;
		const pending: Promise<string>[] = [];
		try {
			const write1 = outcomeOf(owner.writeText(FILE, HEADER));
			pending.push(write1);
			await observe(traps[0].committed.promise, "attempt 1's COMMIT on the server");
			const token1 = await rowToken();
			const first = await Promise.race([write1, Bun.sleep(9_000).then(() => "pending")]);
			if (!first.includes(GAVE_UP)) throw new Error(`UNKNOWN: attempt 1 was not given up on (${first})`);
			release1();
			release1 = undefined;
			// The release's body removed the claim, so the next claim is a new one, registered while attempt 1 runs.
			await owner.drainSessions(() => [FILE]);
			release2 = owner.claimSession?.(ID, FILE) ?? undefined;
			if (typeof release2 !== "function") throw new Error("UNKNOWN: the second claim was not registered");
			phase = "attempt 1 ended";
			traps[0].gate.resolve();
			if ((await traps[0].landed.promise) !== "committed") throw new Error("UNKNOWN: attempt 1 did not commit");
			// Attempt 2: a write runs the second claim's statement once attempt 1 is no longer registered (until then
			// it is refused at once with attempt 1's error), and the trap holds that attempt's COMMIT reply.
			armed = traps[1];
			phase = "attempt 2 held";
			let write2: Promise<string> | undefined;
			for (let tries = 0; tries < 40 && !write2; tries++) {
				const attempt = outcomeOf(owner.writeText(FILE, HEADER));
				pending.push(attempt);
				const sprung = await Promise.race([
					traps[1].sent.promise.then(() => true),
					attempt.then(() => false),
					Bun.sleep(4_000).then(() => false),
				]);
				if (sprung) write2 = attempt;
				else await Bun.sleep(25);
			}
			if (!write2) throw new Error("UNKNOWN: attempt 2 never sent its COMMIT");
			await observe(traps[1].committed.promise, "attempt 2's COMMIT on the server");
			const token2 = await rowToken();
			// Released while attempt 2 is in flight and before the bound gave up on it: the release waits for the
			// claim's queued write, which the bound then refuses.
			release2();
			release2 = undefined;
			const second = await Promise.race([write2, Bun.sleep(9_000).then(() => "pending")]);
			if (!second.includes(GAVE_UP)) throw new Error(`UNKNOWN: attempt 2 was not given up on (${second})`);
			// Long enough for a release that does not wait for attempt 2 to send its delete.
			await Bun.sleep(1_500);
			// Attempt 1's delete may go out in this phase too: it is told apart by its token.
			const deletesWhileHeld = deletes.filter(
				sent => sent.phase === "attempt 2 held" && (token1 === undefined || sent.token !== token1),
			).length;
			phase = "attempt 2 ended";
			traps[1].gate.resolve();
			if ((await traps[1].landed.promise) !== "committed") throw new Error("UNKNOWN: attempt 2 did not commit");
			const drained = await Promise.race([
				owner.drain().then(
					() => "drained",
					() => "drain rejected",
				),
				Bun.sleep(15_000).then(() => "pending"),
			]);
			const rows = (await db.leases(ID)).length;
			const contender = await peer.acquireSessionClaim?.(ID, FILE, { waitMs: 200 }).catch(() => null);
			if (typeof contender === "function") contender();
			await peer.drain();
			const named = (token: string | undefined) =>
				deletes.filter(sent => token !== undefined && sent.token === token).length;
			// Two claims, so two tokens, each a claim's own; none where the lease table has no column for them.
			const valid = (token: string | undefined) => token !== undefined && /^[0-9a-f]{32}$/.test(token);
			const tokens = !hasColumn
				? "no claim token column"
				: valid(token1) && valid(token2) && token1 !== token2
					? "two"
					: `not two claim tokens: ${token1} ${token2}`;
			console.info(
				`RECLAIM-ABANDONED ${JSON.stringify({ deletes, token1, token2, deletesWhileHeld, drained, rows })}`,
			);
			expect({
				tokens,
				deletesWhileHeld,
				deletesOfAttempt1: named(token1),
				deletesOfAttempt2: named(token2),
				deletes: deletes.length,
				rows,
				peerAcquired: typeof contender === "function",
			}).toEqual({
				tokens: "two",
				deletesWhileHeld: 0,
				deletesOfAttempt1: 1,
				deletesOfAttempt2: 1,
				deletes: 2,
				rows: 0,
				peerAcquired: true,
			});
		} finally {
			for (const held of traps) held.gate.resolve();
			release1?.();
			release2?.();
			await Promise.all(pending);
			await owner.drain().catch(() => undefined);
		}
	},
	60_000,
);

it.skipIf(!mysqlUrl)(
	"mysql: a release deletes the row of an attempt given up on, also after the claim's next attempt failed",
	async () => {
		await using db = await openLeaseDb("mysql", mysqlUrl ?? "");
		const trap = heldCommit();
		let armed: HeldCommit | undefined = trap;
		// Set once attempt 1 ended: the claim's next write of the lease row fails before it is sent, so the row stays
		// as attempt 1 committed it.
		let failWrite = false;
		let failed = 0;
		const claimWrite = claimWriteOf(db.leaseTable);
		const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (sql, values) => client.unsafe(sql, values),
			end: () => client.end?.() ?? Promise.resolve(),
			transaction: work => client.transaction(work),
			async reserve() {
				const connection = await client.reserve?.();
				if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
				let claimTx = false;
				const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
					const writesRow = claimWrite.test(sql);
					if (writesRow && failWrite) {
						failWrite = false;
						failed++;
						throw new Error(INJECTED);
					}
					claimTx ||= writesRow;
					const held = claimTx && /^COMMIT\b/.test(sql) ? armed : undefined;
					if (held) armed = undefined;
					try {
						const result = await connection.unsafe(sql, values);
						if (held) {
							// The server answered the COMMIT: the row is there and the attempt is still in flight.
							held.committed.resolve();
							await held.gate.promise;
							held.landed.resolve("committed");
						}
						return result;
					} catch (error) {
						held?.landed.resolve("rolled back");
						throw error;
					}
				};
				return { unsafe, release: () => connection.release(), close: () => connection.close() };
			},
		});
		const owner = await db.open({ wrap, lease: STILL });
		const peer = await db.open({ lease: STILL });
		const claimed = owner.claimSession?.(RETRY_ID, RETRY_FILE);
		if (typeof claimed !== "function") throw new Error("UNKNOWN: the claim was not registered");
		let release: (() => void) | undefined = claimed;
		const pending: Promise<string>[] = [];
		try {
			const write1 = outcomeOf(owner.writeText(RETRY_FILE, RETRY_HEADER));
			pending.push(write1);
			await observe(trap.committed.promise, "attempt 1's COMMIT on the server");
			const first = await Promise.race([write1, Bun.sleep(9_000).then(() => "pending")]);
			if (!first.includes(GAVE_UP)) throw new Error(`UNKNOWN: attempt 1 was not given up on (${first})`);
			trap.gate.resolve();
			if ((await trap.landed.promise) !== "committed") throw new Error("UNKNOWN: attempt 1 did not commit");
			// Attempt 2: a write runs the claim's statement again once attempt 1 is no longer registered (until then
			// it is refused at once with attempt 1's error); its write of the lease row fails before it is sent.
			failWrite = true;
			let second = "pending";
			for (let tries = 0; tries < 40 && failed === 0; tries++) {
				const attempt = outcomeOf(owner.writeText(RETRY_FILE, RETRY_HEADER));
				pending.push(attempt);
				second = await Promise.race([attempt, Bun.sleep(9_000).then(() => "pending")]);
				if (failed === 0) await Bun.sleep(25);
			}
			failWrite = false;
			if (failed === 0) throw new Error(`UNKNOWN: attempt 2 never reached its write of the lease row (${second})`);
			if (!second.startsWith("refused"))
				throw new Error(`UNKNOWN: the write of attempt 2 was not refused (${second})`);
			const before = (await db.leases(RETRY_ID)).length;
			if (before !== 1) throw new Error(`UNKNOWN: attempt 1's row is not there before the release (${before} rows)`);
			release();
			release = undefined;
			const drained = await Promise.race([
				owner.drain().then(
					() => "drained",
					() => "drain rejected",
				),
				Bun.sleep(15_000).then(() => "pending"),
			]);
			const rows = (await db.leases(RETRY_ID)).length;
			const contender = await peer.acquireSessionClaim?.(RETRY_ID, RETRY_FILE, { waitMs: 200 }).catch(() => null);
			if (typeof contender === "function") contender();
			await peer.drain();
			console.info(`RECLAIM-ABANDONED retry ${JSON.stringify({ first, second, before, drained, rows })}`);
			expect({ rows, peerAcquired: typeof contender === "function" }).toEqual({ rows: 0, peerAcquired: true });
		} finally {
			trap.gate.resolve();
			failWrite = false;
			release?.();
			await Promise.all(pending);
			await owner.drain().catch(() => undefined);
		}
	},
	60_000,
);

it.skipIf(!mysqlUrl)(
	"mysql: a claim taken again before its release ran deletes the row its attempt given up on left to it",
	async () => {
		await using db = await openLeaseDb("mysql", mysqlUrl ?? "");
		const trap = heldCommit();
		let armed: HeldCommit | undefined = trap;
		// Each lease-table DELETE the owner sent.
		const deletes: string[] = [];
		const countDelete = (sql: string) => {
			if (/^\s*DELETE FROM/i.test(sql) && sql.includes(db.leaseTable)) deletes.push(sql);
		};
		const claimWrite = claimWriteOf(db.leaseTable);
		const trapped = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (sql, values) => client.unsafe(sql, values),
			end: () => client.end?.() ?? Promise.resolve(),
			transaction: work =>
				client.transaction(transaction =>
					work({
						unsafe(sql, values) {
							countDelete(sql);
							return transaction.unsafe(sql, values);
						},
					}),
				),
			async reserve() {
				const connection = await client.reserve?.();
				if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
				let claimTx = false;
				const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
					countDelete(sql);
					claimTx ||= claimWrite.test(sql);
					const held = claimTx && /^COMMIT\b/.test(sql) ? armed : undefined;
					if (held) armed = undefined;
					try {
						const result = await connection.unsafe(sql, values);
						if (held) {
							// The server answered the COMMIT: the row is there and the attempt is still in flight.
							held.committed.resolve();
							await held.gate.promise;
							held.landed.resolve("committed");
						}
						return result;
					} catch (error) {
						held?.landed.resolve("rolled back");
						throw error;
					}
				};
				return { unsafe, release: () => connection.release(), close: () => connection.close() };
			},
		});
		let blobs: GatedClient | undefined;
		const owner = await db.open({
			lease: STILL,
			wrap: client => {
				blobs = gatedClient(trapped(client), BLOB_INSERT);
				return blobs.client;
			},
		});
		if (!blobs) throw new Error("UNKNOWN: the owner's client was not gated");
		const gate = blobs;
		const blobTier = owner.blobTier;
		if (!blobTier) throw new Error("UNKNOWN: the owner has no blob tier");
		const peer = await db.open({ lease: STILL });
		const claimed = owner.claimSession?.(REVIVED_ID, REVIVED_FILE);
		if (typeof claimed !== "function") throw new Error("UNKNOWN: the claim was not registered");
		let release: (() => void) | undefined = claimed;
		const pending: Promise<string>[] = [];
		try {
			const write1 = outcomeOf(owner.writeText(REVIVED_FILE, REVIVED_HEADER));
			pending.push(write1);
			await observe(trap.committed.promise, "attempt 1's COMMIT on the server");
			const first = await Promise.race([write1, Bun.sleep(9_000).then(() => "pending")]);
			if (!first.includes(GAVE_UP)) throw new Error(`UNKNOWN: attempt 1 was not given up on (${first})`);
			// Released and taken again in the same turn: the release's body finds the claim taken again.
			release();
			release = owner.claimSession?.(REVIVED_ID, REVIVED_FILE) ?? undefined;
			if (typeof release !== "function") throw new Error("UNKNOWN: the claim was not taken again");
			// A write of the claim, held at its image's insert, which it lands before it meets its claim.
			const image = Buffer.from("the revived claim's image");
			const hash = new Bun.SHA256().update(image).digest("hex");
			gate.close();
			blobTier.store(hash, image, "image/png");
			owner.writeTextSync(REVIVED_FILE, transcript(REVIVED_ID, `see blob:sha256:${hash}`));
			const heldWrite = outcomeOf(owner.confirmWrites(REVIVED_FILE));
			pending.push(heldWrite);
			await observe(gate.paused(), "the claim's write at its image's insert");
			// Released again while attempt 1 is in flight: this release waits for the held write.
			release();
			release = undefined;
			trap.gate.resolve();
			if ((await trap.landed.promise) !== "committed") throw new Error("UNKNOWN: attempt 1 did not commit");
			// Long enough for attempt 1's late delete to run, while the claim still holds the session.
			await Bun.sleep(500);
			const deletesBeforeLetGo = deletes.length;
			gate.open();
			const write = await Promise.race([heldWrite, Bun.sleep(15_000).then(() => "pending")]);
			const drained = await Promise.race([
				owner.drain().then(
					() => "drained",
					() => "drain rejected",
				),
				Bun.sleep(15_000).then(() => "pending"),
			]);
			const rows = (await db.leases(REVIVED_ID)).length;
			const contender = await peer
				.acquireSessionClaim?.(REVIVED_ID, REVIVED_FILE, { waitMs: 200 })
				.catch(() => null);
			if (typeof contender === "function") contender();
			await peer.drain();
			console.info(
				`RECLAIM-ABANDONED revived ${JSON.stringify({ first, write, deletesBeforeLetGo, deletes: deletes.length, drained, rows })}`,
			);
			expect({ deletesBeforeLetGo, rows, peerAcquired: typeof contender === "function" }).toEqual({
				deletesBeforeLetGo: 0,
				rows: 0,
				peerAcquired: true,
			});
		} finally {
			trap.gate.resolve();
			gate.open();
			release?.();
			await Promise.all(pending);
			await owner.drain().catch(() => undefined);
		}
	},
	60_000,
);
