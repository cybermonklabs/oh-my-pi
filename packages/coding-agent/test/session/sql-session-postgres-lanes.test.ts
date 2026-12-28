/**
 * On PostgreSQL the store runs every transaction on a connection that the
 * client's pool reserves for it, and the pool hands those out first come,
 * first served. The CLI's pool has two connections, which every session of
 * the process shares, inline subagents included. A read (an `exists` of a
 * path the store has not loaded, as the `agent://` roster climb makes, or the
 * path read that starts a session open) and a lease heartbeat do not wait
 * behind the appends queued before them: the store gives each the next
 * connection that comes free.
 *
 * A new session's open still waits for every append: before it switches to
 * its session, `SessionManager` drains the writes the store has queued, and a
 * manager that has no session file yet drains every one of them. The gate
 * does not change that wait.
 *
 * The client here is the store's own, {@link PostgresStoreClient}, with two
 * connections, as the CLI's is, and holds every append at its `COMMIT` until
 * the test lets the oldest one go, as a busy event loop holds a transaction
 * between two of its statements. Each step lets one append commit; the count
 * of steps is how many connections came free before the read, the open or
 * the heartbeat was done. The store sizes its lane gate from the client's
 * `options.max`: a client that leaves it out gets no gate.
 *
 * Runs where `OMP_TEST_SQL_POSTGRES_URL` names a throwaway server.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { PostgresStoreClient } from "@oh-my-pi/pi-coding-agent/session/sql-postgres-client";
import { pgLaneGate } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-lanes";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageReservedConnection,
	SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { type LeaseDb, openLeaseDb, STILL, transcript, until } from "./sql-session-lease-fixture";

const URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** The CLI's pool (`SESSION_SQL_POOL_MAX` in session-storage-config.ts). */
const POOL = 2;
/** Appends queued behind the two the pool holds. */
const QUEUED = 16;
/** Every append the tests queue: the two that hold the pool and the ones queued behind them. */
const APPENDS = POOL + QUEUED;
/** A lease whose heartbeat comes due while the appends hold the pool, and whose expiry no wait of a test reaches. */
const BEATING = { expiryMs: 120_000, heartbeatMs: 300 };
const SESSION_ID = "01a1f000-0000-7000-8000-00000000a11e";

interface Ticket {
	statements: string[];
	/** Appends let go when the pool gave this transaction its connection. */
	granted?: number;
	release?: () => void;
}

/** Whether `ticket` ran an append (PostgreSQL's append statement, `DialectQueries.pgAppend`, starts so). */
function isAppend(ticket: Ticket): boolean {
	return ticket.statements.some(statement => statement.startsWith("WITH size AS MATERIALIZED"));
}

interface HoldingClient {
	client: SqlSessionStorageClient;
	/** Appends that wait at their `COMMIT` now. */
	held(): number;
	/** Calls of the client's `reserve()` so far. */
	requested(): number;
	/**
	 * For each transaction other than an append, in the order of the calls of
	 * `reserve()` from the `from`-th on: how many appends had been let go when
	 * it got its connection.
	 */
	otherGrants(from: number): number[];
	/** {@link otherGrants} of the transactions that sent a statement `pattern` matches. */
	grantsOf(from: number, pattern: RegExp): number[];
	/** Let the oldest held append commit. */
	releaseOldest(): void;
	/** Let every held append commit, and hold no more. */
	releaseAll(): void;
}

/**
 * A client of `inner`'s connections that holds each append transaction at its
 * `COMMIT` until {@link releaseOldest} lets the oldest held one go, or
 * {@link releaseAll} lets every one go and holds no more. It shows the store
 * `inner`'s own `options`, so the store gates the pool as it gates `inner`'s.
 */
function holdingClient(inner: PostgresStoreClient): HoldingClient {
	const held: Ticket[] = [];
	const tickets: Ticket[] = [];
	let holding = true;
	let released = 0;
	const client: SqlSessionStorageClient = {
		options: inner.options,
		unsafe: (query, values) => inner.unsafe(query, values),
		transaction: callback => inner.transaction(callback),
		end: () => inner.end(),
		async reserve(): Promise<SqlSessionStorageReservedConnection> {
			const ticket: Ticket = { statements: [] };
			tickets.push(ticket);
			const connection = await inner.reserve();
			ticket.granted = released;
			return {
				async unsafe(query, values) {
					if (query === "COMMIT" && holding && isAppend(ticket)) {
						const { promise, resolve } = Promise.withResolvers<void>();
						ticket.release = resolve;
						held.push(ticket);
						await promise;
					}
					ticket.statements.push(query);
					return (await connection.unsafe(query, values)) as SqlSessionStorageResult;
				},
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	};
	return {
		client,
		held: () => held.length,
		requested: () => tickets.length,
		otherGrants: from =>
			tickets
				.slice(from)
				.filter(ticket => !isAppend(ticket))
				.map(ticket => ticket.granted ?? Number.POSITIVE_INFINITY),
		grantsOf: (from, pattern) =>
			tickets
				.slice(from)
				.filter(ticket => ticket.statements.some(statement => pattern.test(statement)))
				.map(ticket => ticket.granted ?? Number.POSITIVE_INFINITY),
		releaseOldest(): void {
			const ticket = held.shift();
			if (!ticket) return;
			released++;
			ticket.release?.();
		},
		releaseAll(): void {
			holding = false;
			for (const ticket of held.splice(0)) {
				released++;
				ticket.release?.();
			}
		},
	};
}

/**
 * A store on `db`'s tables over `pool`, a two-connection client that holds appends, with `lease`, and `count`
 * writers of loaded paths.
 */
async function holdingStore(db: LeaseDb, pool: HoldingClient, count: number, lease = STILL) {
	const storage = await db.open({ wrap: () => pool.client, load: false, lease });
	const writers: SessionStorageWriter[] = [];
	const files: string[] = [];
	for (let i = 0; i < count; i++) {
		const file = db.dir.join("load", `writer-${i}.jsonl`);
		await storage.writeText(file, `${JSON.stringify({ writer: i })}\n`);
		files.push(file);
		writers.push(storage.openWriter(file, { flags: "a" }));
	}
	await storage.drain();
	return { storage, writers, files };
}

/**
 * Let the held appends commit, the oldest first, one each time both
 * connections hold one (or each one still to come does), until `target`
 * settles or all {@link APPENDS} are let go; how many it let go.
 */
async function stepsUntil(pool: HoldingClient, target: Promise<unknown>): Promise<number> {
	let settled = false;
	void target.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	let steps = 0;
	const holders = () => Math.min(POOL, APPENDS - steps);
	await until(() => settled || pool.held() === holders(), 30_000, { what: "both connections holding an append" });
	while (!settled && steps < APPENDS) {
		pool.releaseOldest();
		steps++;
		await until(() => settled || pool.held() === holders(), 30_000, { what: `step ${steps}: the next holder` });
	}
	await target;
	return steps;
}

/**
 * Five macrotask turns. An append reaches the store's pool by microtasks
 * alone once its writer queued it, so after the first turn every append
 * queued before waits for a connection; the others are margin.
 */
async function settleQueue(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

describe.skipIf(!URL)("PostgreSQL session store: a read, a session open and a heartbeat on a busy pool of two", () => {
	it("an exists of an unloaded path waits for one connection, not for every append queued before it", async () => {
		await using db = await openLeaseDb("postgres", URL ?? "");
		const inner = new PostgresStoreClient(db.dsn, { max: POOL, idleTimeoutSeconds: 20 });
		const pool = holdingClient(inner);
		try {
			const { storage, writers, files } = await holdingStore(db, pool, APPENDS);
			const other = await db.open({ load: false, lease: STILL });
			const foreign = db.dir.join("elsewhere", "foreign.jsonl");
			await other.writeText(foreign, transcript("foreign", "written by another process"));
			await other.drain();

			const before = pool.requested();
			const appends = writers.map((writer, i) => writer.append(`${JSON.stringify({ line: i })}\n`));
			await until(() => pool.held() === POOL, 30_000, { what: "the first two appends holding both connections" });
			await settleQueue();
			// Reservations the appends asked the pool for (before the fix; the gate holds them back with it).
			const requested = pool.requested() - before;
			const steps = await stepsUntil(pool, storage.exists(foreign));
			pool.releaseAll();
			await Promise.all(appends);
			await storage.drain();

			console.log(`LANES_EXISTS ${JSON.stringify({ steps, queued: QUEUED, requested })}`);
			// Before the fix the read waited for every append queued before it: QUEUED + 1 steps.
			expect(steps).toBeLessThanOrEqual(1);
			expect(await storage.exists(foreign)).toBe(true);
			for (const [i, file] of files.entries()) {
				expect((await db.row(file))?.content).toBe(
					`${JSON.stringify({ writer: i })}\n${JSON.stringify({ line: i })}\n`,
				);
			}
		} finally {
			// A held append keeps its connection, and `end()` waits for it.
			pool.releaseAll();
			await inner.end();
		}
	}, 120_000);

	it("a new subagent's session open reads its path on the next free connection, then still waits for the queued appends", async () => {
		await using db = await openLeaseDb("postgres", URL ?? "");
		const inner = new PostgresStoreClient(db.dsn, { max: POOL, idleTimeoutSeconds: 20 });
		const pool = holdingClient(inner);
		try {
			const { storage, writers, files } = await holdingStore(db, pool, APPENDS);
			const parent = db.dir.join("sessions", "-project-", "2026-12-30T00-00-00-000Z_parent.jsonl");
			const child = path.join(parent.slice(0, -".jsonl".length), "Worker.jsonl");

			const before = pool.requested();
			const appends = writers.map((writer, i) => writer.append(`${JSON.stringify({ line: i })}\n`));
			await until(() => pool.held() === POOL, 30_000, { what: "the first two appends holding both connections" });
			await settleQueue();
			// Reservations the appends asked the pool for (before the fix; the gate holds them back with it).
			const requested = pool.requested() - before;
			const opening = SessionManager.open(child, undefined, storage, {
				initialCwd: db.dir.join("project"),
				parentSession: parent,
				suppressBreadcrumb: true,
			});
			const steps = await stepsUntil(pool, opening);
			pool.releaseAll();
			await Promise.all(appends);
			const opened = await opening;
			try {
				await storage.drain();
				// The open's first transaction, its path's read, is the first one after the appends.
				const [read] = pool.otherGrants(before);
				console.log(`LANES_OPEN ${JSON.stringify({ read, steps, queued: QUEUED, requested })}`);
				// The read got the first connection that came free. Before the fix it waited for every append
				// queued before it: it got its connection after QUEUED + 1 of them had committed.
				expect(read).toBeLessThanOrEqual(1);
				// The limit: the open then drains every write the store has queued (see the file's comment), so it
				// ends only once the appends commit (`steps` is APPENDS). This test does not pin that wait.
				expect(opened.getSessionFile()).toBe(child);
				expect((await db.row(child))?.content).toContain('"type":"session"');
				for (const [i, file] of files.entries()) {
					expect((await db.row(file))?.content).toBe(
						`${JSON.stringify({ writer: i })}\n${JSON.stringify({ line: i })}\n`,
					);
				}
			} finally {
				await opened.close();
			}
		} finally {
			// A held append keeps its connection, and `end()` waits for it.
			pool.releaseAll();
			await inner.end();
		}
	}, 120_000);

	it("a lease heartbeat waits for one connection, not for every append queued before it", async () => {
		await using db = await openLeaseDb("postgres", URL ?? "");
		const inner = new PostgresStoreClient(db.dsn, { max: POOL, idleTimeoutSeconds: 20 });
		const pool = holdingClient(inner);
		const heartbeat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at`);
		try {
			const { storage, writers, files } = await holdingStore(db, pool, APPENDS, BEATING);
			const session = db.dir.join("sessions", "-project-", `2026-12-30T00-00-00-000Z_${SESSION_ID}.jsonl`);
			const release = await storage.acquireSessionClaim?.(SESSION_ID, session);
			await storage.writeText(session, transcript(SESSION_ID, "claimed"));
			await storage.drain();
			// The store's gate of this pool, sized by the client's `options.max`; none without it.
			const gate = pgLaneGate(pool.client);

			const before = pool.requested();
			const appends = writers.map((writer, i) => writer.append(`${JSON.stringify({ line: i })}\n`));
			await until(() => pool.held() === POOL, 30_000, { what: "the first two appends holding both connections" });
			await settleQueue();
			// The claim's next heartbeat comes due and waits for a connection: in the gate's interactive lane, or,
			// with no gate, in the pool's own queue behind every append.
			await until(() => (gate?.waiting("interactive") ?? 0) > 0 || pool.requested() - before > APPENDS, 30_000, {
				what: "a heartbeat waiting for a connection",
			});
			const beating = until(() => pool.grantsOf(before, heartbeat).length > 0, 60_000, {
				what: "the heartbeat's UPDATE",
			});
			const steps = await stepsUntil(pool, beating);
			pool.releaseAll();
			await Promise.all(appends);
			await storage.drain();
			const [beat] = pool.grantsOf(before, heartbeat);

			console.log(`LANES_HEARTBEAT ${JSON.stringify({ beat, steps, queued: QUEUED, gate: gate?.slots ?? null })}`);
			// Without the gate the heartbeat got its connection after every append queued before it had committed:
			// QUEUED + 1 of them.
			expect(gate?.slots).toBe(POOL);
			expect(beat).toBeLessThanOrEqual(1);
			expect(storage.sessionClaimLost?.(SESSION_ID)).toBe(false);
			for (const [i, file] of files.entries()) {
				expect((await db.row(file))?.content).toBe(
					`${JSON.stringify({ writer: i })}\n${JSON.stringify({ line: i })}\n`,
				);
			}
			release?.();
			await storage.drain();
		} finally {
			// A held append keeps its connection, and `end()` waits for it.
			pool.releaseAll();
			await inner.end();
		}
	}, 120_000);
});
