import { expect, it, spyOn } from "bun:test";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { FILE, HEADER, ID, mustObserve } from "./sql-lease-commit-gate";
import { ROW_LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

const mysql = ROW_LEASE_BACKENDS.find(backend => backend.adapter === "mysql");
const otherId = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e51";
const otherFile = `/sessions/probe/2026-01-01T00-00-00-000Z_${otherId}.jsonl`;

// A claim whose COMMIT reply never comes: the MySQL claim runs on a connection the store reserved, so the
// reply bound closes that connection instead of leaving the attempt on it, as the PostgreSQL claim does. The
// pool serves the next write from another connection, and the delete the stalled attempt still holds up is
// reported by the session it belongs to.
it.skipIf(!mysql?.url)(
	"mysql: the reply bound closes the claim's own connection and says which session it left",
	async () => {
		await using db = await openLeaseDb("mysql", mysql?.url ?? "");
		const committed = Promise.withResolvers<void>();
		const deliver = Promise.withResolvers<void>();
		const isClaim = (sql: string) => /INSERT INTO/i.test(sql) && sql.includes(db.leaseTable);
		let holding = false;
		let closedWhileHeld = false;
		let releasedWhileHeld = false;
		const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			...client,
			unsafe: (sql, values) => client.unsafe(sql, values),
			async reserve() {
				const connection = await client.reserve?.();
				if (!connection) throw new Error("UNKNOWN: no reserved SQL connection");
				let claim = false;
				const unsafe: SqlSessionStorageTransaction["unsafe"] = async (sql, values) => {
					claim ||= isClaim(sql);
					const mine = claim && /^COMMIT\b/.test(sql) && !holding;
					const result = await connection.unsafe(sql, values);
					if (mine) {
						// The row is committed; the store's attempt waits here for a reply that never comes.
						holding = true;
						committed.resolve();
						await deliver.promise;
						holding = false;
					}
					return result;
				};
				return {
					unsafe,
					release: () => {
						if (holding && claim) releasedWhileHeld = true;
						return connection.release();
					},
					close: () => {
						if (holding && claim) closedWhileHeld = true;
						return connection.close();
					},
				};
			},
		});
		const storage = await db.open({ wrap, poolMax: SESSION_SQL_POOL_MAX });
		const release = storage.claimSession?.(ID, FILE);
		if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
		const write = storage.writeText(FILE, HEADER).then(
			() => "written",
			(err: Error) => err.message,
		);
		const warnings = spyOn(logger, "warn");
		try {
			await mustObserve(committed.promise, "server COMMIT");
			expect((await db.leases(ID)).length).toBe(1);
			expect(await write).toContain("did not answer within its bound");
			// The bound closes the connection it gave the attempt, so the server is free of it.
			const closedByTheBound = closedWhileHeld && !releasedWhileHeld;
			// The pool opens another connection in its place: the next write of another session lands.
			const next = await storage.writeText(otherFile, transcript(otherId, "a write after the stall")).then(
				() => "written",
				(err: Error) => err.message,
			);
			release();
			const drained = await Promise.race([
				storage.drain().then(
					() => "returned",
					() => "rejected",
				),
				Bun.sleep(6_000).then(() => "still waiting"),
			]);
			const saidWhichSession = warnings.mock.calls.some(
				([message, fields]) =>
					String(message).includes("drained with a session lease") &&
					(fields as { sessionId?: string } | undefined)?.sessionId === ID,
			);
			expect({ closedByTheBound, next, drained, saidWhichSession }).toEqual({
				closedByTheBound: true,
				next: "written",
				drained: "returned",
				saidWhichSession: true,
			});
		} finally {
			deliver.resolve();
			release();
			await write;
			warnings.mockRestore();
			await storage.drain().catch(() => undefined);
		}
	},
	40_000,
);
