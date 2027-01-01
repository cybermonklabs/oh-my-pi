/**
 * The holder's own heartbeat stalls inside its update on the server, so it holds the lease row for longer than a
 * write's fence waits. No idle bound ends a heartbeat whose update still runs. PostgreSQL only, when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isSessionStoreOutage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { type LeaseDb, openLeaseDb, reserveWrapped, transcript, until, userTurn } from "./sql-session-lease-fixture";

const url = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ID = "01a1f100-0000-7000-8000-00000000be47";
const LEASE = { expiryMs: 20_000, heartbeatMs: 1000 };
const STALL_MS = 5000;

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
}

/** Once armed, the next heartbeat's update sleeps on the server after it has locked the row, in the same statement. */
function stallOneHeartbeat(db: LeaseDb) {
	const heartbeat = new RegExp(
		`(UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at = [^;]* RETURNING session_id)(;|$)`,
	);
	let armed = false;
	let update: Promise<unknown> | undefined;
	const watch = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (!armed || !heartbeat.test(query)) return connection.unsafe(query, values);
			armed = false;
			const running = Promise.resolve(
				connection.unsafe(
					`/* ${db.leaseTable} */ ${query.replace(heartbeat, `$1, pg_catalog.pg_sleep(${STALL_MS / 1000})$2`)}`,
					values,
				),
			);
			update = running.catch(() => undefined);
			return running;
		},
	});
	const stalled = async (): Promise<boolean> =>
		(
			await db.sql(
				"SELECT pid FROM pg_catalog.pg_stat_activity WHERE wait_event = 'PgSleep' AND strpos(query, @1) > 0",
				[db.leaseTable],
			)
		).length > 0;
	return {
		wrap: (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(connection => callback(watch(connection))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, watch),
		}),
		/** Resolves once the update holds the row. */
		async begin(): Promise<void> {
			armed = true;
			await until(stalled, 10_000, { what: "a heartbeat's update stalled on the server", pollMs: 10 });
		},
		/** Resolves once the stalled update has answered: the server's activity view can miss a sleep that still runs. */
		end: async () => {
			await update;
		},
	};
}

describe.skipIf(!url)("a heartbeat that stalls 5 s inside its update", () => {
	it("refuses the write at its fence's bound with the lock's error, writes nothing and keeps the claim", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const stall = stallOneHeartbeat(db);
		const storage = await db.open({ lease: LEASE, wrap: stall.wrap });
		const file = sessionFile(db);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "before"));
		await storage.drain();
		const holders = (await db.leases(ID)).map(lease => lease.holder);
		await stall.begin();
		const started = performance.now();
		const outcome = await storage.writeText(file, transcript(ID, "behind the heartbeat")).then(
			() => "written",
			(error: unknown) => error,
		);
		const waitedMs = performance.now() - started;
		expect(outcome).toMatchObject({ cause: { errno: "55P03" } });
		expect({
			outage: isSessionStoreOutage(outcome),
			atItsBound: waitedMs >= 1900 && waitedMs < 4500,
			lost: storage.sessionClaimLost?.(ID),
			stored: (await db.row(file))?.content,
		}).toEqual({ outage: true, atItsBound: true, lost: false, stored: transcript(ID, "before") });
		await storage.drain().catch(() => undefined);
		await stall.end();
		await storage.writeText(file, transcript(ID, "after it"));
		await storage.drain();
		expect({
			holders: (await db.leases(ID)).map(lease => lease.holder),
			lost: storage.sessionClaimLost?.(ID),
			stored: (await db.row(file))?.content,
		}).toEqual({ holders, lost: false, stored: transcript(ID, "after it") });
		release?.();
	}, 40_000);

	it("lands a session's entry once after it, with no other call, the same id and no notice", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const stall = stallOneHeartbeat(db);
		const storage = await db.open({ lease: LEASE, wrap: stall.wrap });
		const file = sessionFile(db);
		await storage.writeText(file, transcript(ID, "before"));
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		const notices: SessionPersistenceNotice[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice));
		await manager.claimOpenedSession({});
		await manager.flush();
		const stored = async () => ((await db.row(file))?.content ?? "").split("behind the heartbeat").length - 1;
		await stall.begin();
		manager.appendMessage(userTurn("behind the heartbeat"));
		await stall.end();
		await until(async () => (await stored()) > 0, 10_000).catch(() => undefined);
		expect({ stored: await stored(), id: manager.getSessionId(), notices }).toEqual({
			stored: 1,
			id: ID,
			notices: [],
		});
		await manager.close();
	}, 40_000);
});
