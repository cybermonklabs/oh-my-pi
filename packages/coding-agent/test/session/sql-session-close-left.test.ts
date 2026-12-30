/**
 * What a session manager's close waits for on a SQL store once the manager has left a session (`/new`, a fork): the
 * transcripts of that session's subagents, which can still be written. Such a write has no claim of its own. While the
 * left session's claim is being released, the release waits for the write; once the claim has gone, nothing at the
 * process's exit does. The close waits for that release too. A flush waits for its own session alone. Runs against PostgreSQL and MySQL when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database; `indexed-session-storage-drain.test.ts` holds
 * the same for a store without claims.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	STILL,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// The waits are real: the store talks to a database server, which no fake timer reaches. A close is given a few
// seconds to finish while the transcript's write is held; a close that does not wait for that write finishes at once.
const HELD_MS = 3_000;
const LEFT = "01a2f000-0000-7000-8000-0000000000e2";
const WORKER = "01a2f000-0000-7000-8000-0000000000e3";
const CHILD = path.join(import.meta.dir, "sql-session-left-exit-child.ts");

/**
 * A manager on a stored session, the transcript of a subagent of that session, and gates on two of the store's writes:
 * those of the transcript, and the deletes of a lease, of `heldLease` alone when given.
 */
async function openedSession(db: LeaseDb, heldLease?: string) {
	const sessions = path.join(db.dir.path(), "sessions");
	const file = path.join(sessions, `2026-12-28T00-00-00-000Z_${LEFT}.jsonl`);
	const worker = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
	let workerGate: GatedClient | undefined;
	let leaseGate: GatedClient | undefined;
	const store = await db.open({
		lease: STILL,
		wrap: client => {
			// The fixture's gate matches a statement, so a lease delete of another session, and a write of another
			// path, are told apart by the values each statement carries.
			const deletes = new RegExp(`^DELETE FROM \\S*${db.leaseTable}`);
			leaseGate = gatedClient(
				client,
				(query, values) =>
					deletes.test(query) && (heldLease === undefined || (values ?? []).some(value => value === heldLease)),
				"before",
			);
			workerGate = gatedClient(
				leaseGate.client,
				(_query, values) => (values ?? []).some(value => value === worker),
				"before",
			);
			return workerGate.client;
		},
	});
	if (!workerGate || !leaseGate) throw new Error("the store's client was not gated");
	const manager = await SessionManager.open(file, sessions, store, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const queueWorker = () => store.writeTextSync(worker, transcript(WORKER, "the subagent's last line"));
	return { store, manager, worker, workerGate, leaseGate, queueWorker };
}

/** Close `manager`; `closed` says whether the close has returned. */
function closing(manager: SessionManager) {
	const state = { closed: false, done: Promise.resolve() };
	state.done = manager.close().then(() => {
		state.closed = true;
	});
	return state;
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`the close of a manager that left a session (${adapter})`, () => {
		for (const { how, leave } of [
			{ how: "/new", leave: (manager: SessionManager) => manager.newSession() },
			{ how: "a fork", leave: (manager: SessionManager) => manager.fork() },
		]) {
			it(`waits for a subagent's write that was open when ${how} left its session, and a flush does not`, async () => {
				// If this regresses, the process exits once the close returned: a write still open at the end of the
				// exit's bounds is lost.
				await using db = await openLeaseDb(adapter, url ?? "");
				const { manager, worker, workerGate, queueWorker } = await openedSession(db);
				workerGate.close();
				queueWorker();
				await workerGate.paused();
				try {
					await leave(manager);
					manager.appendMessage({ role: "user", content: "in the new session", timestamp: Date.now() });
					let flushed = false;
					const flush = manager.flush().then(() => {
						flushed = true;
					});
					await until(() => flushed, 10_000, {
						what: "the new session's flush while the left one's write is held",
					});
					await flush;
					const close = closing(manager);
					await until(() => close.closed, HELD_MS).catch(() => undefined);
					expect(close.closed).toBe(false);
					workerGate.open();
					await close.done;
				} finally {
					workerGate.open();
				}
				expect((await db.row(worker))?.content).toContain("the subagent's last line");
			}, 60_000);
		}

		it("waits for a subagent's write queued after the left session's claim has gone", async () => {
			// If this regresses, no claim is left that holds the exit open, so even a short write that overlaps the
			// close is lost.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { store, manager, worker, workerGate, queueWorker } = await openedSession(db);
			await manager.newSession();
			await store.drain();
			expect(await db.leases(LEFT)).toEqual([]);
			workerGate.close();
			queueWorker();
			await workerGate.paused();
			try {
				const close = closing(manager);
				await until(() => close.closed, HELD_MS).catch(() => undefined);
				expect(close.closed).toBe(false);
				workerGate.open();
				await close.done;
			} finally {
				workerGate.open();
			}
			expect((await db.row(worker))?.content).toContain("the subagent's last line");
		}, 60_000);

		it("waits for a subagent's write queued while the close waits for its own session's release", async () => {
			// If this regresses, the close does not look at the left session again after that wait, so a write queued
			// during it is lost.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { store, manager, worker, workerGate, leaseGate, queueWorker } = await openedSession(db);
			await manager.newSession();
			await store.drain();
			workerGate.close();
			leaseGate.close();
			try {
				const close = closing(manager);
				await leaseGate.paused();
				queueWorker();
				await workerGate.paused();
				leaseGate.open();
				await until(() => close.closed, HELD_MS).catch(() => undefined);
				expect(close.closed).toBe(false);
				workerGate.open();
				await close.done;
			} finally {
				leaseGate.open();
				workerGate.open();
			}
			expect((await db.row(worker))?.content).toContain("the subagent's last line");
		}, 60_000);

		it("waits for the release of the left session's claim", async () => {
			// If this regresses, a process that exits after the close can leave the left session's lease behind, and
			// another process waits for its expiry before it can open that session.
			await using db = await openLeaseDb(adapter, url ?? "");
			const { manager, leaseGate } = await openedSession(db, LEFT);
			leaseGate.close();
			try {
				await manager.newSession();
				await leaseGate.paused();
				const close = closing(manager);
				// Less than the release's own bound, after which nothing waits for it.
				await until(() => close.closed, 1_000).catch(() => undefined);
				expect(close.closed).toBe(false);
				leaseGate.open();
				await close.done;
			} finally {
				leaseGate.open();
			}
			expect(await db.leases(LEFT)).toEqual([]);
		}, 60_000);

		it("stores that write when the process ends as the program does, by a dispose and postmortem's quit", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const child = Bun.spawn(
				[
					process.execPath,
					CHILD,
					JSON.stringify({
						dsn: db.dsn,
						table: db.table,
						leaseTable: db.leaseTable,
						dir: db.dir.path(),
						delayMs: 2_000,
						workerId: WORKER,
					}),
				],
				{
					env: { ...process.env, PI_CODING_AGENT_DIR: path.join(db.dir.path(), "agent") },
					stdout: "pipe",
					stderr: "pipe",
					signal: AbortSignal.timeout(60_000),
				},
			);
			const [worker, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
			expect((await db.row(worker.trim()))?.content ?? "the store has no row").toContain("the subagent's last line");
		}, 90_000);

		/** Run the child with `options`, and report its exit and whether the subagent's line was stored. */
		async function exitingChild(
			db: LeaseDb,
			options: { delayMs: number; scenario: string; setBoundMs?: number; env?: Record<string, string> },
		): Promise<{ code: number; stderr: string; stored: boolean }> {
			const child = Bun.spawn(
				[
					process.execPath,
					CHILD,
					JSON.stringify({
						dsn: db.dsn,
						table: db.table,
						leaseTable: db.leaseTable,
						dir: db.dir.path(),
						delayMs: options.delayMs,
						workerId: WORKER,
						scenario: options.scenario,
						setBoundMs: options.setBoundMs,
					}),
				],
				{
					env: {
						...process.env,
						...options.env,
						PI_CODING_AGENT_DIR: path.join(db.dir.path(), "agent"),
					},
					stdout: "pipe",
					stderr: "pipe",
					signal: AbortSignal.timeout(120_000),
				},
			);
			const [worker, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			const stored = ((await db.row(worker.trim()))?.content ?? "").includes("the subagent's last line");
			return { code, stderr: code === 0 ? "" : stderr, stored };
		}

		for (const scenario of ["plain", "new", "fork", "switch"] as const) {
			it(`stores a write held longer than a close's old bound, and shorter than the claim, after ${scenario}`, async () => {
				// A held write and one that never settles look the same from inside the manager; only the claim tells
				// them apart. If this regresses, a close gives up on a write the store was still going to take, and
				// the process exits with it gone: a bound shorter than a legitimate hold is a lost write.
				await using db = await openLeaseDb(adapter, url ?? "");
				expect(await exitingChild(db, { delayMs: 12_000, scenario })).toEqual({
					code: 0,
					stderr: "",
					stored: true,
				});
			}, 120_000);
		}

		it("stores that write when the environment raises a bound code set at load", async () => {
			// The environment is the deployment's knob: a module that sets the bound at load may not keep an
			// operator from raising it. If this regresses, a bound nobody can raise rules the process.
			await using db = await openLeaseDb(adapter, url ?? "");
			expect(
				await exitingChild(db, {
					delayMs: 12_000,
					scenario: "new",
					setBoundMs: 500,
					env: { OMP_SESSION_CLOSE_DRAIN_MS: "60000" },
				}),
			).toEqual({ code: 0, stderr: "", stored: true });
		}, 120_000);

		it("gives up on a write held past the bound, and says which path, when the bound is set short", async () => {
			// The other side of the same row: with the bound below the hold, the close reports rather than waits.
			// Its exit is not clean, and the line is not stored: the loss is loud, as the bound's report says.
			await using db = await openLeaseDb(adapter, url ?? "");
			const ended = await exitingChild(db, {
				delayMs: 12_000,
				scenario: "new",
				env: { OMP_SESSION_CLOSE_DRAIN_MS: "500" },
			});
			expect({ stored: ended.stored, names: ended.stderr.includes("Worker.jsonl") || ended.code !== 0 }).toEqual({
				stored: false,
				names: true,
			});
		}, 120_000);
	});
}
