/**
 * A release whose `DELETE` the release bound stopped waiting for.
 *
 * The store claims the session again without waiting for that `DELETE`, which may never answer. Every claim of the
 * store names one lease token, so a delete keyed by session and token alone would remove the row the new claim
 * committed once the stalled delete ran; the delete also names the claim it frees, so it leaves that row.
 * The wrapper holds the release's delete before it reaches the server: on PostgreSQL the `DELETE` itself, on MySQL
 * and MariaDB the release's locking read of the row (so no lock is taken while it is held). The release bound gives
 * up and warns; the store claims the session again and writes; then the held delete goes out. The row must be there
 * once the write landed and the held delete ran. The control releases with nothing held: the delete ends within the
 * bound and the next claim keeps its row.
 *
 * A drain that stops waiting for it names it as a release. The claim was released while its statement had not
 * answered, so the release registered a late delete in case the reply bound gave up on that statement; the
 * statement then answered. The drain's warning names a release that has not finished, not a claim attempt.
 */
import { expect, it, spyOn } from "bun:test";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorageAdapter,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger, toError } from "@oh-my-pi/pi-utils";
import { FILE, HEADER, ID, mustObserve } from "./sql-lease-commit-gate";
import { type LeaseDb, openLeaseDb, ROW_LEASE_BACKENDS, STILL } from "./sql-session-lease-fixture";

/** Holds of an owner store's statements, each armed once. */
interface Holds {
	wrap: (client: SqlSessionStorageClient) => SqlSessionStorageClient;
	/** Hold the next release delete before it is sent: PostgreSQL's `DELETE`, MySQL's locking read before it. */
	armDelete(): void;
	deleteHeld: PromiseWithResolvers<void>;
	letGoDelete: PromiseWithResolvers<void>;
	/**
	 * How the held delete ended once let go: "ok" once its transaction committed, "failed: …", or before that "not
	 * held", "sent", or "deleted" (its `DELETE` answered, its transaction not yet committed).
	 */
	deleteOutcome(): string;
	/** Lease-table statements sent while the delete was held: the new claim's, which no longer wait for it. */
	sentWhileHeld: string[];
	/** Hold the reply of the next claim's `COMMIT`, after the server answered it, until `deliver`. */
	armReply(): void;
	replyHeld: PromiseWithResolvers<void>;
	deliver: PromiseWithResolvers<void>;
}

function holds(db: LeaseDb, adapter: SqlSessionStorageAdapter): Holds {
	// The statement the delete hold stops before it is sent: the release's own, by this store's token.
	const isHeldDelete = (sql: string) =>
		sql.includes(db.leaseTable) &&
		(adapter === "postgres"
			? /^\s*DELETE FROM/i.test(sql)
			: /holder = \?(?:\s+AND claim_token = \?)?\s+FOR UPDATE NOWAIT/i.test(sql));
	const isClaim = (sql: string) => /INSERT INTO/i.test(sql) && sql.includes(db.leaseTable);
	let holdDelete = false;
	let holdReply = false;
	let holding = false;
	let deleteOutcome = "not held";
	const sentWhileHeld: string[] = [];
	const deleteHeld = Promise.withResolvers<void>();
	const letGoDelete = Promise.withResolvers<void>();
	const replyHeld = Promise.withResolvers<void>();
	const deliver = Promise.withResolvers<void>();
	const reply = async () => {
		if (!holdReply) return;
		holdReply = false;
		replyHeld.resolve();
		await deliver.promise;
	};
	const send = async <T>(sql: string, run: () => Promise<T>): Promise<T> => {
		if (holdDelete && isHeldDelete(sql)) {
			holdDelete = false;
			holding = true;
			deleteHeld.resolve();
			await letGoDelete.promise;
			holding = false;
			deleteOutcome = "sent";
		} else if (holding && sql.includes(db.leaseTable)) sentWhileHeld.push(sql.slice(0, 120));
		// The release's DELETE once let go (on MySQL the statement after the held locking read).
		const deletes = deleteOutcome === "sent" && /^\s*DELETE FROM/i.test(sql) && sql.includes(db.leaseTable);
		try {
			const result = await run();
			if (deletes) deleteOutcome = "deleted";
			return result;
		} catch (error) {
			if (deleteOutcome === "sent" || deleteOutcome === "deleted")
				deleteOutcome = `failed: ${toError(error).message}`;
			throw error;
		}
	};
	// The delete ran once its transaction committed: a reader sees the row until then.
	const settled = (committed: boolean, error?: unknown) => {
		if (deleteOutcome !== "deleted") return;
		deleteOutcome = committed ? "ok" : `failed: ${error === undefined ? "rolled back" : toError(error).message}`;
	};
	// One connection's statements: a claim's `COMMIT` (or a one-shot query that ends with one) holds its reply. A
	// MySQL claim's statements carry the attempt's token in a comment after the text, so the COMMIT starts the text.
	// `ranDelete` hears that the let-go delete ran on this connection; its COMMIT or ROLLBACK there settles it.
	const gated = (
		unsafe: SqlSessionStorageTransaction["unsafe"],
		ranDelete?: () => void,
	): SqlSessionStorageTransaction["unsafe"] => {
		let claim = false;
		let deleted = false;
		return async (sql, values) => {
			claim ||= isClaim(sql);
			const result = await send(sql, () => unsafe(sql, values));
			if (!deleted && deleteOutcome === "deleted" && /^\s*DELETE FROM/i.test(sql) && sql.includes(db.leaseTable)) {
				deleted = true;
				ranDelete?.();
			}
			if (deleted && /^\s*(?:COMMIT|ROLLBACK)\b/i.test(sql)) settled(/^\s*COMMIT\b/i.test(sql));
			if (claim && (/^\s*COMMIT\b/i.test(sql) || /\bCOMMIT\s*;?\s*$/i.test(sql))) await reply();
			return result;
		};
	};
	const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: (sql, values) => client.unsafe(sql, values),
		end: () => client.end?.() ?? Promise.resolve(),
		async transaction(work) {
			let claim = false;
			// Whether the let-go delete ran in this transaction: it ran once the transaction committed.
			let ranDelete = false;
			const result = await client
				.transaction(transaction =>
					work({
						unsafe: gated(
							(sql, values) => {
								claim ||= isClaim(sql);
								return transaction.unsafe(sql, values);
							},
							() => {
								ranDelete = true;
							},
						),
					}),
				)
				.catch((error: unknown) => {
					if (ranDelete) settled(false, error);
					throw error;
				});
			if (ranDelete) settled(true);
			if (claim) await reply();
			return result;
		},
		async reserve() {
			const connection = await client.reserve?.();
			if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
			return {
				unsafe: gated((sql, values) => connection.unsafe(sql, values)),
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	});
	return {
		wrap,
		armDelete: () => {
			holdDelete = true;
		},
		deleteHeld,
		letGoDelete,
		deleteOutcome: () => deleteOutcome,
		sentWhileHeld,
		armReply: () => {
			holdReply = true;
		},
		replyHeld,
		deliver,
	};
}

const sessionWarnings = (warn: { mock: { calls: unknown[][] } }, includes: string): string[] =>
	warn.mock.calls.flatMap(([message, fields]) =>
		String(message).includes(includes) && (fields as { sessionId?: string } | undefined)?.sessionId === ID
			? [String(message)]
			: [],
	);

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const held of [true, false]) {
		it.skipIf(!url)(
			`${adapter}: ${held ? "" : "control: "}a claim after a release whose delete ${held ? "outlasted the bound" : "ended in time"} keeps its row`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const hold = holds(db, adapter);
				// The held delete keeps one connection of the store's pool while the claim runs: the hold is the
				// harness's, not a wait of the store's, so the pool is one wider than deployed.
				const owner = await db.open({ wrap: hold.wrap, lease: STILL, poolMax: SESSION_SQL_POOL_MAX + 1 });
				const warn = spyOn(logger, "warn");
				let release2: (() => void) | undefined;
				let write: Promise<string> | undefined;
				try {
					const release1 = await owner.acquireSessionClaim?.(ID, FILE);
					if (typeof release1 !== "function") throw new Error("UNKNOWN: the first claim was not acquired");
					const [first] = await db.leases(ID);
					if (!first) throw new Error("UNKNOWN: the first claim left no lease row");
					if (held) hold.armDelete();
					release1();
					if (held) {
						await mustObserve(hold.deleteHeld.promise, "the release's delete");
						// The release bound (2 s and its grace) stops waiting for the held delete and says so.
						const deadline = performance.now() + 5_000;
						const gaveUp = () => sessionWarnings(warn, "stopped waiting to release a session lease").length > 0;
						while (!gaveUp() && performance.now() < deadline) await Bun.sleep(50);
						if (!gaveUp()) throw new Error("UNKNOWN: the release bound did not give up on the held delete");
					} else {
						await owner.drain();
					}
					release2 = owner.claimSession?.(ID, FILE) ?? undefined;
					if (typeof release2 !== "function") throw new Error("UNKNOWN: the second claim was not registered");
					write = owner.writeText(FILE, HEADER).then(
						() => "written",
						(error: Error) => `refused: ${error.message}`,
					);
					// The claim does not wait for the held delete: it commits its row, and the write lands, while the
					// delete is held. Then the delete goes out.
					const written = await Promise.race([write, Bun.sleep(9_000).then(() => "pending")]);
					hold.letGoDelete.resolve();
					// A delete that names no claim removes the new claim's row once it ran. The held send goes on only
					// in a later turn, so this waits until the delete answered or failed.
					const ranBy = performance.now() + 5_000;
					const ran = () => hold.deleteOutcome() === "ok" || hold.deleteOutcome().startsWith("failed");
					while (held && !ran() && performance.now() < ranBy) await Bun.sleep(25);
					if (held && hold.deleteOutcome() !== "ok") {
						throw new Error(`UNKNOWN: the held delete did not run on the server (${hold.deleteOutcome()})`);
					}
					const rows = await db.leases(ID);
					console.info(
						`STALLED-DELETE ${adapter} ${JSON.stringify({ held, written, deleteOutcome: hold.deleteOutcome(), sentWhileHeld: hold.sentWhileHeld, rows: rows.length })}`,
					);
					expect({
						written,
						rows: rows.length,
						holder: rows[0]?.holder,
					}).toEqual({
						written: "written",
						rows: 1,
						holder: first.holder,
					});
				} finally {
					hold.letGoDelete.resolve();
					warn.mockRestore();
					if (write) await write;
					release2?.();
					await owner.drain().catch(() => undefined);
				}
			},
			30_000,
		);
	}

	it.skipIf(!url)(
		`${adapter}: a drain past the stalled delete of a claim released before its statement answered names a release`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const hold = holds(db, adapter);
			// As above: the held delete keeps one connection of the pool.
			const owner = await db.open({ wrap: hold.wrap, lease: STILL, poolMax: SESSION_SQL_POOL_MAX + 1 });
			const warn = spyOn(logger, "warn");
			let release: (() => void) | undefined;
			try {
				hold.armReply();
				release = owner.claimSession?.(ID, FILE) ?? undefined;
				if (typeof release !== "function") throw new Error("UNKNOWN: the claim was not registered");
				// The server committed the claim's row; its answer is held, so the claim is still pending.
				await mustObserve(hold.replyHeld.promise, "the claim's COMMIT reply");
				hold.armDelete();
				release();
				release = undefined;
				// The drain starts waiting for the release while the release still waits for the claim's answer, so its
				// bound ends before the release's own bound for the delete, which starts once the claim answered.
				const drained = Promise.race([
					owner.drain().then(
						() => "drained",
						(error: Error) => `rejected: ${error.message}`,
					),
					Bun.sleep(9_000).then(() => "pending"),
				]);
				await Bun.sleep(300);
				// The claim answers within its bound; the release's own delete is then held.
				hold.deliver.resolve();
				await mustObserve(hold.deleteHeld.promise, "the release's delete");
				const outcome = await drained;
				const said = sessionWarnings(warn, "drained with a session lease");
				console.info(`RELEASE-REASON ${adapter} ${JSON.stringify({ drained: outcome, said })}`);
				expect({ drained: outcome, said }).toEqual({
					drained: "drained",
					said: ["SqlSessionStorage drained with a session lease whose release has not finished"],
				});
			} finally {
				hold.deliver.resolve();
				hold.letGoDelete.resolve();
				warn.mockRestore();
				release?.();
				await owner.drain().catch(() => undefined);
			}
		},
		30_000,
	);
}
