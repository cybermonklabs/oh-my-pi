/**
 * The holder's own heartbeat stalls inside its update on the server, so it holds the lease row for longer than a
 * write's fence waits. PostgreSQL ends a heartbeat that idles between its statements, but not one whose update still
 * runs. The update takes the row `FOR NO KEY UPDATE`, and a write's fence reads it `FOR KEY SHARE`, which that lock
 * does not block, so the write does not wait for the beat. PostgreSQL only, when `OMP_TEST_SQL_POSTGRES_URL` names a
 * database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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

/**
 * Once armed, the next heartbeat's update sleeps on the server after it has locked the row, in the same statement. On
 * PostgreSQL the update sits inside the one query that carries the whole beat, so the sleep goes after its own
 * `RETURNING session_id`, before the statements that follow it in that query.
 */
function stallOneHeartbeat(db: LeaseDb) {
	const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at = .*? RETURNING session_id`);
	let armed = false;
	let update: Promise<unknown> | undefined;
	const watch = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (!armed || !heartbeat.test(query)) return connection.unsafe(query, values);
			armed = false;
			const running = Promise.resolve(
				connection.unsafe(`${query}, pg_catalog.pg_sleep(${STALL_MS / 1000})`, values),
			);
			update = running.catch(() => undefined);
			return running;
		},
	});
	// The backend asleep while it holds a lock on this lease table. Not by its query text: pg_stat_activity keeps
	// only the first `track_activity_query_size` bytes (1 kB by default), and the beat's one query names the table
	// after its opening, past that.
	const stalled = async (): Promise<boolean> =>
		(
			await db.sql(
				"SELECT a.pid FROM pg_catalog.pg_stat_activity a JOIN pg_catalog.pg_locks l ON l.pid = a.pid " +
					"WHERE a.wait_event = 'PgSleep' AND l.relation = pg_catalog.to_regclass(@1)",
				[`public.${db.leaseTable}`],
			)
		).length > 0;
	// `watch` puts its sleep at the end of the query. The beat's one query goes on past its update, so under `watch`
	// this moves that sleep to just after the update's own `RETURNING session_id`, and sees when the update answers.
	const sleep = `, pg_catalog.pg_sleep(${STALL_MS / 1000})`;
	let answered = false;
	const inPlace = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (!query.endsWith(sleep)) return connection.unsafe(query, values);
			const running = Promise.resolve(
				connection.unsafe(
					query.slice(0, -sleep.length).replace(heartbeat, statement => `${statement}${sleep}`),
					values,
				),
			);
			const answer = (): void => {
				answered = true;
			};
			void running.then(answer, answer);
			return running;
		},
	});
	const watched = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction =>
		watch(inPlace(connection));
	return {
		wrap: (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(connection => callback(watched(connection))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, watched),
		}),
		/**
		 * Whether the update has not answered yet, so its transaction still holds the row. Read in the client: the
		 * server's activity view can miss a sleep that still runs.
		 */
		unanswered: (): boolean => update !== undefined && !answered,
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
	it("lands the write while the update holds the row, without waiting for it, and keeps the claim", async () => {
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
		expect({
			outcome,
			// Well inside the fence's 2 s bound: a fence that waited for the update is refused at that bound.
			prompt: waitedMs < 1000,
			// The write began and ended before the update answered, so while it held the row.
			duringTheStall: stall.unanswered(),
			lost: storage.sessionClaimLost?.(ID),
			stored: (await db.row(file))?.content,
		}).toEqual({
			outcome: "written",
			prompt: true,
			duringTheStall: true,
			lost: false,
			stored: transcript(ID, "behind the heartbeat"),
		});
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

	it("lands a session's entry once, with no other call, the same id and no notice", async () => {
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
