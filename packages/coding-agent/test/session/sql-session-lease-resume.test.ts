/**
 * `omp --resume` of a session another omp process holds, on SQL session
 * storage, through the CLI's own `createSessionManager` in real processes.
 * An explicit open waits up to 35 s for another holder's lease to go or expire.
 * Live-holder cases use a lease whose expiry and self-fence outlast the row,
 * so delayed heartbeat renewal cannot change a held-session case into a takeover.
 * The resume moves to a minted id before `session_start` sees the held one.
 * A killed holder's lease expires, so the resume keeps its id. Under
 * `OMP_SESSION_EXCLUSIVE=1` the process exits non-zero instead of moving the id.
 * SQLite takes the kernel's lock, which needs no wait. PostgreSQL and MySQL run when
 * `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it, onTestFinished } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SESSION_TRANSFER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import {
	DB_NOW,
	HELD_LEASE,
	LEASE_BACKENDS,
	type LeaseDb,
	LeaseProcess,
	type LeaseProcessConfig,
	openLeaseDb,
	ROW_GUARD_MS,
	ROW_LEASE_BACKENDS,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// The database's lease clock and another process's heartbeat are real; fake timers cannot advance either.

// A new id each run: file storage's claim is an OS lock keyed by the session id alone, machine-wide, so two runs of
// this file at once under one fixed id would meet each other's holder.
const ID = Bun.randomUUIDv7();
const EXPIRY_MS = 30_000;
const RESUME_WAIT_MS = EXPIRY_MS + 5000;
/**
 * The claim's wait in the case whose holder's lease expires during it. The claim's next attempt waits at the test's
 * gate, bounded only by {@link ROW_GUARD_MS}, so the test need not open the gate within this wait: a gate opened
 * after it gives the claim one final attempt.
 */
const EXPIRING_WAIT_MS = 2 * EXPIRY_MS;
/** How long the setup of a held session lock or lease row lock may take: a connection and one statement. */
const LOCK_SETUP_MS = 30_000;
/**
 * How long a case's cleanup may take: a lock setup still under way, within {@link LOCK_SETUP_MS}, then the lock's
 * release and the child's exit. Bun gives `onTestFinished` 5 s unless told otherwise.
 */
const CLEANUP_MS = LOCK_SETUP_MS + 30_000;

interface Session {
	dir: string;
	file: string;
	cwd: string;
	config: LeaseProcessConfig;
}

/** Session {@link ID} stored in `db`, its directory, and the configuration processes open the store with. */
async function storedSession(db: LeaseDb): Promise<Session> {
	const cwd = db.dir.path();
	const dir = db.dir.join("sessions");
	const file = path.join(dir, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
	const storage = await db.open({ claims: false });
	await storage.writeText(file, transcript(ID, "before", cwd));
	await storage.drain();
	return { dir, file, cwd, config: { dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, durable: db.durable } };
}

function resumeById(session: Session, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		op: "resume",
		args: ["--session-dir", session.dir, "--resume", ID],
		cwd: session.cwd,
		sessionStart: true,
		...extra,
	};
}

function continueRecent(session: Session): Record<string, unknown> {
	return { op: "resume", args: ["--session-dir", session.dir, "--continue"], cwd: session.cwd, sessionStart: true };
}

const EXCLUSIVE = { OMP_SESSION_EXCLUSIVE: "1" };

/** Both sides need the same expiry: a claimant judges another holder's lease by its own configuration. */
function liveHolder(config: LeaseProcessConfig): LeaseProcessConfig {
	return { ...config, lease: HELD_LEASE };
}

/** Above the 2 s for which a stop looks up who holds its session, and far below a lease's expiry. */
const STOP_WAIT_MS = 5000;

/** The exit code of `process` when it exits within `ms`, else `undefined`: for a check that it still runs. */
async function exitOf(process: LeaseProcess, ms: number): Promise<number | undefined> {
	return Promise.race([process.exited, Bun.sleep(ms).then(() => undefined)]);
}

/**
 * The exit code of `process`, once `answer`, what its last command gave, names `stop`. The answer comes first: a process
 * that answered without stopping may never exit.
 */
async function exitAfterStop(process: LeaseProcess, answer: string, stop: string): Promise<number> {
	expect(answer).toContain(stop);
	return process.exited;
}

/** Kill `child` if it still runs, and wait for it to exit. */
async function killChild(child: LeaseProcess): Promise<void> {
	if ((await exitOf(child, 0)) !== undefined) return;
	try {
		process.kill(child.pid, "SIGKILL");
	} catch {
		// It exited meanwhile.
	}
	await child.exited;
}

/**
 * Clean up after the running case, also when its limit ends it while it still waits (Bun then starts the next case
 * without unwinding it): kill `child` if it still runs, then release the lock the case takes, if any. The returned
 * function takes the lock's setup before the case awaits it, so the cleanup owns a setup still under way: the setup
 * ends within its own bound, holding the lock, which the cleanup releases, or failed, with its connection closed. It
 * gives the case the lock's release, which runs at most once, so the case's own `finally` and this cleanup may both
 * call it. Under `bun test --concurrent` Bun allows `onTestFinished` only in a serial case, so the cases that call
 * this are `it.serial`.
 */
function cleanUpAfterCase(child: LeaseProcess): (setup: Promise<() => Promise<void>>) => Promise<() => Promise<void>> {
	let held: Promise<() => Promise<void>> | undefined;
	onTestFinished(async () => {
		try {
			await killChild(child);
		} finally {
			const release = await held?.catch(() => undefined);
			await release?.();
		}
	}, CLEANUP_MS);
	return setup => {
		let released: Promise<void> | undefined;
		held = setup.then(release => () => {
			released ??= release();
			return released;
		});
		return held;
	};
}

/**
 * Send `command`, which ends in an exclusive stop, to `child`, and wait until `child` exits: its exit code and its
 * stderr. The wait ends on the exit; the case's limit, {@link ROW_GUARD_MS}, bounds it.
 */
async function stopOf(
	child: LeaseProcess,
	command: Record<string, unknown>,
): Promise<{ exitCode: number; stderr: string }> {
	// The command gets no answer: the stop ends the process first.
	void child.run(command).catch(() => undefined);
	const exitCode = await child.exited;
	return { exitCode, stderr: await child.stderr() };
}

/** The stop line `stderr` holds for session {@link ID}, or `undefined` when it holds none. */
function stopLineOf(stderr: string): string | undefined {
	return stderr.split("\n").find(line => line.startsWith(`Session ${ID} stops (`));
}

/** The stop line of a claim whose final attempt met lock contention while the lease row names an expired holder. */
function contentionStop(host: string, pid: number): string {
	return (
		`Session ${ID} stops (open-elsewhere): database lock contention blocked its final claim attempt; ` +
		`its lease row names host ${host}, pid ${pid}, whose heartbeat has expired. ` +
		"OMP_SESSION_EXCLUSIVE=1 keeps it from moving to another id."
	);
}

/**
 * Hold `sessionId`'s PostgreSQL session lock shared, in a transaction of another connection, until the returned
 * function runs. A claim tries that advisory lock before it touches the lease row, and the fence of a write made
 * without the session's claim holds it shared until the write's transaction ends; a claimed write's fence locks the
 * lease row instead. The lock is tried, not waited for, and the setup is bounded: a lock held exclusively elsewhere,
 * or a connection that does not answer within {@link LOCK_SETUP_MS}, fails the setup and closes its connection.
 */
async function holdSessionLock(db: LeaseDb, sessionId: string): Promise<() => Promise<void>> {
	const client = new SQL(db.dsn, { max: 1 });
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	const held = client.begin(async transaction => {
		// The store's key: the lease table as PostgreSQL resolves it, then the session id.
		const [row] = await transaction.unsafe(
			"SELECT pg_catalog.pg_try_advisory_xact_lock_shared(7302512, pg_catalog.hashtext(pg_catalog.textcat($1, $2))) AS locked",
			[`"public".${db.leaseTable}:`, sessionId],
		);
		if (row?.locked !== true) throw new Error(`session ${sessionId}'s lock is held exclusively elsewhere`);
		locked.resolve();
		await unlock.promise;
	});
	held.catch((err: unknown) => locked.reject(err));
	try {
		await withTimeout(
			locked.promise,
			LOCK_SETUP_MS,
			`session ${sessionId}'s lock was not held within ${LOCK_SETUP_MS} ms`,
		);
	} catch (error) {
		unlock.resolve();
		await client.close({ timeout: 0 });
		throw error;
	}
	return async () => {
		unlock.resolve();
		try {
			await held;
		} finally {
			await client.close();
		}
	};
}

/** The header (first session entry) of the transcript `content`. */
function headerOf(content: string): Record<string, unknown> {
	const line = content.split("\n").find(candidate => candidate.includes('"type":"session"')) ?? "{}";
	return JSON.parse(line) as Record<string, unknown>;
}

/** A copy of session {@link ID} an older build wrote: its header continues the session, and a marker names it. */
async function plantContinuation(db: LeaseDb, session: Session): Promise<{ copyId: string; copy: string }> {
	const copyId = "01a1f200-0000-7000-8000-0000000000c2";
	const copy = path.join(session.dir, `2026-11-17T00-00-05-000Z_${copyId}.jsonl`);
	const later = "2026-11-17T00:00:05.000Z";
	const planter = await db.open({ claims: false });
	await planter.writeText(
		copy,
		`${[
			{
				type: "session",
				version: 3,
				id: copyId,
				timestamp: later,
				cwd: session.cwd,
				continuationOf: ID,
				parentSession: ID,
			},
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: later,
				message: { role: "user", content: "the copy", timestamp: 2 },
			},
		]
			.map(entry => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	// 4de591c2's `<old stem>.continuation` marker, naming the copy.
	await planter.writeText(`${session.file.slice(0, -".jsonl".length)}.continuation`, copyId);
	await planter.drain();
	return { copyId, copy };
}

/** Append a `departed` entry to session {@link ID}, as another process's `omp session moved` does. */
async function appendDeparted(db: LeaseDb, session: Session): Promise<void> {
	const marker = await SessionManager.open(session.file, session.dir, await db.open({ claims: false }), {
		suppressBreadcrumb: true,
	});
	marker.appendCustomMessageEntry(SESSION_TRANSFER_MESSAGE_TYPE, "moved", true, {
		kind: "departed",
		to: "another-box",
	});
	await marker.close();
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`omp --resume of a held SQL session (${adapter})`, () => {
		it(
			"moves a second live process to a fork before session_start, which names X and no continuation, and leaves X alone",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "", { durable: true });
				const session = await storedSession(db);
				await using holder = await LeaseProcess.start(liveHolder(session.config), db.dir.join("holder"));
				expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);
				const held = await db.row(session.file);

				const second = await LeaseProcess.start(liveHolder(session.config), db.dir.join("second"));
				const resumed = await second.run(resumeById(session, { turns: 2 }));
				await second[Symbol.asyncDispose]();

				expect(resumed.error).toBeUndefined();
				expect(resumed.sessionId).not.toBe(ID);
				expect(resumed.sessionStartId).toBe(resumed.sessionId);
				expect(resumed.notices).toEqual([
					{ reason: "open-elsewhere", from: session.file, to: resumed.sessionFile ?? "" },
				]);
				expect(await db.row(session.file)).toEqual(held);
				const fork = (await db.row(resumed.sessionFile ?? ""))?.content ?? "";
				expect([fork.includes(`resumed by ${second.pid}`), fork.includes(`resumed by ${second.pid} (2)`)]).toEqual([
					true,
					true,
				]);
				// The writer leaves no pointer: a fork of X, and nothing that sends a resume of X to it.
				const { parentSession, continuationOf } = headerOf(fork);
				expect({ parentSession, continuationOf }).toEqual({ parentSession: ID, continuationOf: undefined });
				expect((await db.paths()).filter(file => file.endsWith(".continuation"))).toEqual([]);
				if (adapter === "sqlite") {
					// A held OS lock always means a live holder, so neither the claim nor the resume waits for it to go.
					expect(resumed.stderr).not.toContain("held by another omp process");
					expect(resumed.waitedMs).toBeLessThan(5000);
				} else {
					expect(resumed.elapsedMs).toBeGreaterThanOrEqual(RESUME_WAIT_MS - 1000);
					expect(resumed.stderr).toContain(`Session ${ID} is held by another omp process (host `);
					expect(resumed.stderr).toContain(`pid ${holder.pid}); waiting up to 35 s for its lease to expire`);
				}
			},
			ROW_GUARD_MS,
		);

		it(
			"keeps the id when the holder was killed: the resume waits out its lease and appends to the session",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "", { durable: true });
				const session = await storedSession(db);
				const config = liveHolder(session.config);
				const holder = await LeaseProcess.start(config, db.dir.join("holder"));
				expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);
				const host = adapter === "sqlite" ? undefined : (await db.leases(ID))[0]?.host;
				await holder.kill();

				await using second = await LeaseProcess.start(
					{
						...config,
						...(adapter === "sqlite" ? {} : { ageLeaseOnWait: { adapter, ms: HELD_LEASE.expiryMs + 1 } }),
					},
					db.dir.join("second"),
				);
				const waitLine =
					`Session ${ID} is held by another omp process (host ${host}, pid ${holder.pid}); ` +
					`waiting up to ${RESUME_WAIT_MS / 1000} s for its lease to expire`;
				const resumed = await second.run(resumeById(session));

				expect(resumed.error).toBeUndefined();
				expect([resumed.sessionId, resumed.sessionStartId, resumed.sessionFile]).toEqual([ID, ID, session.file]);
				expect(resumed.notices).toEqual([]);
				const content = (await db.row(session.file))?.content ?? "";
				expect([content.includes(`held by ${holder.pid}`), content.includes(`resumed by ${second.pid}`)]).toEqual([
					true,
					true,
				]);
				if (adapter === "sqlite") {
					// The kernel dropped the dead holder's lock at once, and the resume holds the session now.
					expect(resumed.stderr).not.toContain("held by another omp process");
					expect(await (await db.open()).acquireSessionClaim?.(ID, session.file)).toBeNull();
				} else {
					// It waited for the dead holder's lease, and holds the session now.
					expect(resumed.stderr).toContain(waitLine);
					expect((await db.leases(ID)).map(lease => lease.pid)).toEqual([second.pid]);
				}
			},
			ROW_GUARD_MS,
		);

		it(
			"with --continue, moves a second live process to a minted id before session_start, too",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await using holder = await LeaseProcess.start(liveHolder(session.config), db.dir.join("holder"));
				expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);
				const held = await db.row(session.file);

				await using second = await LeaseProcess.start(liveHolder(session.config), db.dir.join("second"));
				const continued = await second.run(continueRecent(session));

				expect(continued.error).toBeUndefined();
				expect([continued.sessionId === ID, continued.sessionStartId === continued.sessionId]).toEqual([
					false,
					true,
				]);
				expect(await db.row(session.file)).toEqual(held);
				if (adapter !== "sqlite") expect(continued.elapsedMs).toBeGreaterThanOrEqual(RESUME_WAIT_MS - 1000);
			},
			ROW_GUARD_MS,
		);

		it(
			"opens exactly the session an exact --resume id names, following no continuation header or marker",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await plantContinuation(db, session);

				await using resumed = await LeaseProcess.start(session.config, db.dir.join("resumed"));
				const opened = await resumed.run(resumeById(session));

				expect([opened.error, opened.sessionId, opened.sessionFile]).toEqual([undefined, ID, session.file]);
			},
			ROW_GUARD_MS,
		);

		it(
			"with OMP_SESSION_EXCLUSIVE=1, opens exactly the session a --resume path names, following no continuation",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await plantContinuation(db, session);

				await using resumed = await LeaseProcess.start(session.config, db.dir.join("resumed"), EXCLUSIVE);
				const opened = await resumed.run({
					op: "resume",
					args: ["--session-dir", session.dir, "--resume", session.file],
					cwd: session.cwd,
					sessionStart: true,
				});

				expect([opened.error, opened.sessionId, opened.sessionFile]).toEqual([undefined, ID, session.file]);
			},
			ROW_GUARD_MS,
		);

		it(
			"with OMP_SESSION_EXCLUSIVE=1, logs a departed entry and opens the session, writing its next turn there",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await appendDeparted(db, session);
				const before = await db.paths();

				await using resumed = await LeaseProcess.start(session.config, db.dir.join("resumed"), EXCLUSIVE);
				const opened = await resumed.run(resumeById(session)).catch((err: unknown) => ({ error: String(err) }));

				expect({
					error: opened.error,
					sessionId: "sessionId" in opened ? opened.sessionId : undefined,
					logged:
						"stderr" in opened &&
						opened.stderr?.includes(`Session ${ID} holds a departed entry (moved to another-box)`),
				}).toEqual({ error: undefined, sessionId: ID, logged: true });
				expect((await db.row(session.file))?.content).toContain(`resumed by ${resumed.pid}`);
				expect(await db.paths()).toEqual(before);
				expect(await exitOf(resumed, 1000)).toBeUndefined();
			},
			ROW_GUARD_MS,
		);

		it(
			"with the automatic resume, claims the newest session at open without waiting, moving a held one off before session_start",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const config = liveHolder({ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable });
				await using second = await LeaseProcess.start(config, db.dir.join("second"));
				const cwd = db.dir.path();
				// The automatic resume looks in the default session directory of the second process's home.
				const dir = (await second.run({ op: "defaultSessionDir", cwd })).sessionDir ?? "";
				const file = path.join(dir, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
				const writer = await db.open({ claims: false });
				await writer.writeText(file, transcript(ID, "before", cwd));
				await writer.drain();
				await using holder = await LeaseProcess.start(config, db.dir.join("holder"));
				expect((await holder.run({ op: "hold", file, sessionDir: dir })).sessionId).toBe(ID);
				const held = await db.row(file);

				const resumed = await second.run({
					op: "resume",
					args: [],
					cwd,
					sessionStart: true,
					settings: { autoResume: true },
				});

				expect(resumed.error).toBeUndefined();
				expect([resumed.sessionId === ID, resumed.sessionStartId === resumed.sessionId]).toEqual([false, true]);
				expect(resumed.notices).toEqual([{ reason: "open-elsewhere", from: file, to: resumed.sessionFile ?? "" }]);
				// A start that names no session and picks none never waits.
				expect(resumed.elapsedMs).toBeLessThan(10_000);
				expect(await db.row(file)).toEqual(held);
			},
			ROW_GUARD_MS,
		);

		for (const via of ["switch", "rpc"] as const) {
			it(
				`with ${via === "rpc" ? "RPC open_session" : "switchSession"}, takes the lease before the id, so nothing sees X while it waits`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const session = await storedSession(db);
					await using holder = await LeaseProcess.start(liveHolder(session.config), db.dir.join("holder"));
					expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(
						ID,
					);
					const held = await db.row(session.file);

					await using second = await LeaseProcess.start(liveHolder(session.config), db.dir.join("second"));
					const switched = await second.run({
						op: "switch",
						via,
						cwd: session.cwd,
						scratchDir: db.dir.join("scratch"),
						file: session.file,
						dir: session.dir,
					});

					expect(switched.error).toBeUndefined();
					const seenX = [
						...(switched.events ?? []).filter(event => event.id === ID).map(event => event.type),
						...(switched.polled ?? []).filter(id => id === ID).map(() => "poll"),
					];
					expect({ seenX, movedOff: switched.sessionId !== ID }).toEqual({ seenX: [], movedOff: true });
					expect(await db.row(session.file)).toEqual(held);
					if (adapter !== "sqlite") {
						expect(switched.elapsedMs).toBeGreaterThanOrEqual(RESUME_WAIT_MS - 1000);
						// While it waited the manager reported the session it switched from, then the fork.
						expect(switched.polled?.[0]).toBe(switched.scratchId);
					}
				},
				ROW_GUARD_MS,
			);
		}

		it(
			"claims a fresh session at its first write, so a --resume of it from another process waits and moves off",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const config = liveHolder({ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable });
				const dir = db.dir.join("sessions");
				await using first = await LeaseProcess.start(config, db.dir.join("first"));
				const created = await first.run({ op: "create", cwd: db.dir.path(), sessionDir: dir });
				const freshId = created.sessionId ?? "";
				const before = await db.row(created.sessionFile ?? "");

				await using second = await LeaseProcess.start(config, db.dir.join("second"));
				const resumed = await second.run({
					op: "resume",
					args: ["--session-dir", dir, "--resume", freshId],
					cwd: db.dir.path(),
					sessionStart: true,
				});

				expect(resumed.error).toBeUndefined();
				expect(resumed.sessionId === freshId).toBe(false);
				expect(await db.row(created.sessionFile ?? "")).toEqual(before);
				if (adapter !== "sqlite") expect(resumed.elapsedMs).toBeGreaterThanOrEqual(RESUME_WAIT_MS - 1000);
			},
			ROW_GUARD_MS,
		);
	});
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`omp --resume <id> under OMP_SESSION_EXCLUSIVE=1 (${adapter})`, () => {
		it(
			"exits non-zero naming the holder when the session is still held after the wait, and writes no sibling",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await using holder = await LeaseProcess.start(liveHolder(session.config), db.dir.join("holder"));
				expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);
				const before = await db.paths();

				await using resumed = await LeaseProcess.start(
					liveHolder(session.config),
					db.dir.join("resumed"),
					EXCLUSIVE,
				);
				const failure = await resumed.run(resumeById(session)).then(
					opened => `opened ${opened.sessionId} ${opened.error ?? ""}`,
					(err: unknown) => String(err),
				);

				expect(failure).toContain(`pid ${holder.pid})`);
				const stop = `Session ${ID} stops (open-elsewhere): another omp process holds its lease (host `;
				expect(await exitAfterStop(resumed, failure, stop)).toBe(1);
				expect(await db.paths()).toEqual(before);
			},
			ROW_GUARD_MS,
		);

		for (const via of ["resume", "switch", "rpc"] as const) {
			it.serial(
				`with ${via === "rpc" ? "RPC open_session" : via === "switch" ? "switchSession" : "--resume"}, reports lock contention and an expired holder when a transaction still locks its lease`,
				async () => {
					// A holder whose process died during a write: its heartbeat expired long ago, but the write it left open
					// on the server still locks the lease row, so no claim can take the row until the server ends that write.
					await using db = await openLeaseDb(adapter, url ?? "");
					const session = await storedSession(db);
					await db.open();
					await db.sql(
						`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
							`VALUES (@1, @2, @3, @4, ${DB_NOW[adapter]} - 120000, ${DB_NOW[adapter]} - 120000)`,
						[ID, "0".repeat(32), "a-dead-host", 4242],
					);
					// The process starts before the lock is taken, so the lock is given back before the process is disposed.
					await using stopped = await LeaseProcess.start(session.config, db.dir.join("stopped"), EXCLUSIVE);
					const held = cleanUpAfterCase(stopped);
					const unlock = await held(db.lockLeaseRow(ID, LOCK_SETUP_MS));
					try {
						const command =
							via === "resume"
								? resumeById(session)
								: {
										op: "switch",
										via,
										cwd: session.cwd,
										scratchDir: db.dir.join("scratch"),
										file: session.file,
										dir: session.dir,
									};
						const { exitCode, stderr } = await stopOf(stopped, command);

						expect({
							exitCode,
							saysHeld: stderr.includes("another omp process holds its lease"),
							stop: stopLineOf(stderr),
						}).toEqual({ exitCode: 1, saysHeld: false, stop: contentionStop("a-dead-host", 4242) });
					} finally {
						await unlock();
					}
				},
				ROW_GUARD_MS,
			);
		}

		it.serial(
			"reads the holder again at the stop, so a lease that expired during the wait is not called held",
			async () => {
				// The wait hears a live holder; that holder's lease then expires and another transaction locks the row. The
				// claim makes no attempt meanwhile: its wait is held at a gate until the lock is on.
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await db.open();
				await db.sql(
					`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
						`VALUES (@1, @2, @3, @4, ${DB_NOW[adapter]}, ${DB_NOW[adapter]})`,
					[ID, "1".repeat(32), "a-host-that-stops", 4343],
				);
				// The claimant judges the holder by its own lease, HELD_LEASE, so the row is live however slowly the test
				// runs, until the test ages it.
				await using opened = await LeaseProcess.start(liveHolder(session.config), db.dir.join("opened"), EXCLUSIVE);
				const held = cleanUpAfterCase(opened);
				const gate = db.dir.join("gate");
				// The claim's wait hears the live holder and stops at the gate, before its next attempt.
				const waited = opened.run({
					op: "openWaiting",
					file: session.file,
					sessionDir: session.dir,
					waitMs: EXPIRING_WAIT_MS,
					gate,
					gateMs: ROW_GUARD_MS,
				});
				await Promise.race([
					until(() => fs.existsSync(`${gate}.waiting`), ROW_GUARD_MS, {
						what: "the claim's wait to reach the gate",
					}),
					waited.then(answer => {
						throw new Error(`the open answered before its wait reached the gate: ${JSON.stringify(answer)}`);
					}),
				]);
				// The claim cannot try while it waits at the gate, so the lease is expired outright and the row is locked
				// before the gate opens, however late the wait reached the gate.
				await db.ageLease(ID, HELD_LEASE.expiryMs + 60_000);
				const unlock = await held(db.lockLeaseRow(ID, LOCK_SETUP_MS));
				try {
					fs.writeFileSync(gate, "");
					// The open answers once its gate opens.
					const answer = await waited;
					expect(answer.waiting).toBe(true);
					const { exitCode, stderr } = await stopOf(opened, { op: "settleWaiting" });
					const [lease] = await db.leases(ID);

					expect({
						exitCode,
						// No claim took the row: it still names the holder whose lease expired.
						rowKept: lease?.holder === "1".repeat(32),
						saysHeld: stderr.includes("another omp process holds its lease"),
						// The stop's own read of the row found its heartbeat expired.
						stop: stopLineOf(stderr),
					}).toEqual({
						exitCode: 1,
						rowKept: true,
						saysHeld: false,
						stop: contentionStop("a-host-that-stops", 4343),
					});
				} finally {
					await unlock();
				}
			},
			ROW_GUARD_MS,
		);

		it.serial.skipIf(adapter !== "postgres")(
			"with --resume, reports lock contention and an expired holder when a transaction holds the session's lock",
			async () => {
				// PostgreSQL's claim tries the session's advisory lock before it touches the lease row. The lock is held
				// shared, as the fence of a write made without the session's claim holds it while that write is open, so the
				// claim never reaches the expired row.
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await db.open();
				await db.sql(
					`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
						`VALUES (@1, @2, @3, @4, ${DB_NOW[adapter]} - 120000, ${DB_NOW[adapter]} - 120000)`,
					[ID, "0".repeat(32), "a-dead-host", 4242],
				);
				// The process starts before the lock is taken, so the lock is given back before the process is disposed.
				await using stopped = await LeaseProcess.start(session.config, db.dir.join("stopped"), EXCLUSIVE);
				const held = cleanUpAfterCase(stopped);
				const unlock = await held(holdSessionLock(db, ID));
				try {
					const { exitCode, stderr } = await stopOf(stopped, resumeById(session));
					const [lease] = await db.leases(ID);

					expect({
						exitCode,
						// Only the session's lock kept the claim out: no claim took the expired row over.
						rowKept: lease?.holder === "0".repeat(32),
						saysHeld: stderr.includes("another omp process holds its lease"),
						stop: stopLineOf(stderr),
					}).toEqual({ exitCode: 1, rowKept: true, saysHeld: false, stop: contentionStop("a-dead-host", 4242) });
				} finally {
					await unlock();
				}
			},
			ROW_GUARD_MS,
		);

		it(
			"exits non-zero when a heartbeat finds its lease taken over, instead of moving to a sibling",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await using resumed = await LeaseProcess.start(session.config, db.dir.join("resumed"), EXCLUSIVE);
				const opened = await resumed.run(resumeById(session));
				expect([opened.sessionId, opened.notices]).toEqual([ID, []]);
				const before = await db.row(session.file);

				// Another holder took the lease over; the next heartbeat (every 10 s) finds it.
				await db.sql(`UPDATE ${db.leaseTable} SET holder = 'another-holder' WHERE session_id = @1`, [ID]);
				const exitCode = await resumed.exited;

				expect(exitCode).toBe(1);
				expect(await resumed.stderr()).toContain(
					`Session ${ID} stops (open-elsewhere): another omp process took its lease over`,
				);
				expect(await db.paths()).toEqual([session.file]);
				expect(await db.row(session.file)).toEqual(before);
			},
			ROW_GUARD_MS,
		);

		it(
			"exits non-zero when a heartbeat finds its lease row gone, instead of moving to a sibling",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await using resumed = await LeaseProcess.start(session.config, db.dir.join("resumed"), EXCLUSIVE);
				const opened = await resumed.run(resumeById(session));
				expect([opened.sessionId, opened.notices]).toEqual([ID, []]);
				const before = await db.row(session.file);

				// Another holder came, wrote and released: only a release deletes a row.
				await db.sql(`DELETE FROM ${db.leaseTable} WHERE session_id = @1`, [ID]);
				const exitCode = await resumed.exited;

				expect(exitCode).toBe(1);
				expect(await resumed.stderr()).toContain(`Session ${ID} stops (open-elsewhere)`);
				expect(await db.paths()).toEqual([session.file]);
				expect(await db.row(session.file)).toEqual(before);
			},
			ROW_GUARD_MS,
		);

		it(
			"takes over a lease whose heartbeat another login set far in the future, without waiting for it, and runs",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				await db.sql(
					`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
						"VALUES (@1, 'another-login', 'elsewhere', 1, 0, 9223372036854775807)",
					[ID],
				);

				await using resumed = await LeaseProcess.start(session.config, db.dir.join("resumed"), EXCLUSIVE);
				const opened = await resumed.run(resumeById(session)).catch((err: unknown) => ({
					error: String(err),
					sessionId: undefined,
					stderr: undefined,
					waitedMs: undefined,
				}));

				expect({ error: opened.error, sessionId: opened.sessionId }).toEqual({ error: undefined, sessionId: ID });
				// A claim that starts to wait for the holder says so.
				expect(opened.stderr).not.toContain("held by another omp process");
				// One that waits in silence shows here. The first claim takes the row, and nobody else holds a lock on it.
				expect(opened.waitedMs).toBe(0);
				expect((await db.leases(ID)).map(lease => lease.pid)).toEqual([resumed.pid]);
				expect(await exitOf(resumed, 1000)).toBeUndefined();
			},
			ROW_GUARD_MS,
		);
	});

	describe.skipIf(!url)(`a stopped holder of a SQL session (${adapter})`, () => {
		it(
			"has its next write after a takeover refused by the database fence, and moves off without writing X",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const session = await storedSession(db);
				// The holder's self-fence must outlast the row despite explicit database lease aging.
				const heldConfig = liveHolder(session.config);
				await using holder = await LeaseProcess.start(heldConfig, db.dir.join("holder"));
				expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);
				process.kill(holder.pid, "SIGSTOP");
				let taken: (() => void) | null | undefined;
				try {
					// The stopped holder looks dead to the database: another holder takes the lease over.
					await db.ageLease(ID, HELD_LEASE.expiryMs + 60_000);
					taken = await (await db.open({ lease: heldConfig.lease })).acquireSessionClaim?.(ID, session.file);
				} finally {
					process.kill(holder.pid, "SIGCONT");
				}
				expect(taken).toBeFunction();
				const before = await db.row(session.file);

				const late = await holder.run({ op: "append", text: "after the takeover" });

				expect({ error: late.error, movedOff: late.sessionId !== ID }).toEqual({
					error: undefined,
					movedOff: true,
				});
				expect(await db.row(session.file)).toEqual(before);
				expect((await db.row(late.sessionFile ?? ""))?.content).toContain("after the takeover");
				taken?.();
			},
			ROW_GUARD_MS,
		);
	});
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(
		`omp --resume <id> under OMP_SESSION_EXCLUSIVE=1 when an older build writes the file (${adapter})`,
		() => {
			// Through an append; a rewrite a caller asks for recovers the same way (see the manager rows).
			it(
				"exits non-zero naming contested when an append and every full write meet a file an older build changed",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "", { durable: true });
					const session = await storedSession(db);
					await using resumed = await LeaseProcess.start(session.config, db.dir.join("resumed"), EXCLUSIVE);
					expect((await resumed.run(resumeById(session))).sessionId).toBe(ID);

					const failure = await resumed.run({ op: "append", text: "after the older build", contested: true }).then(
						done => `appended ${done.sessionId} ${done.error ?? ""}`,
						(err: unknown) => String(err),
					);

					expect(await exitAfterStop(resumed, failure, `Session ${ID} stops (contested)`)).toBe(1);
					expect(await resumed.waitedMs()).toBeLessThan(STOP_WAIT_MS);
					expect(await db.paths()).toEqual([session.file]);
				},
				ROW_GUARD_MS,
			);

			it(
				"exits non-zero naming replaced when an older build put another session over its file",
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "", { durable: true });
					const session = await storedSession(db);
					await using resumed = await LeaseProcess.start(session.config, db.dir.join("resumed"), EXCLUSIVE);
					expect((await resumed.run(resumeById(session))).sessionId).toBe(ID);
					const older = await db.open({ claims: false });
					const replacement = transcript("01a1f200-0000-7000-8000-0000000000d4", "another session", session.cwd);
					await older.writeText(session.file, replacement);
					await older.drain();

					const failure = await resumed.run({ op: "append", text: "after the older build" }).then(
						done => `appended ${done.sessionId} ${done.error ?? ""}`,
						(err: unknown) => String(err),
					);

					expect(await exitAfterStop(resumed, failure, `Session ${ID} stops (replaced)`)).toBe(1);
					expect(await resumed.waitedMs()).toBeLessThan(STOP_WAIT_MS);
					expect(await db.paths()).toEqual([session.file]);
					expect((await db.row(session.file))?.content).toBe(replacement);
				},
				ROW_GUARD_MS,
			);
		},
	);
}

// The same paths on file storage.
describe("omp --resume <id> under OMP_SESSION_EXCLUSIVE=1 on file storage", () => {
	/** Session {@link ID} written to disk in a fresh directory, and a process configuration on file storage. */
	async function fileSession(dir: TempDir): Promise<Session> {
		const cwd = dir.path();
		const sessions = dir.join("sessions");
		const file = path.join(sessions, `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
		await Bun.write(file, transcript(ID, "before", cwd));
		return { dir: sessions, file, cwd, config: { dsn: "", table: "", leaseTable: "", storage: "file" } };
	}

	it(
		"exits non-zero naming contested when every full write meets a file another writer changed",
		async () => {
			using dir = TempDir.createSync("@omp-exclusive-contested-");
			const session = await fileSession(dir);
			await using resumed = await LeaseProcess.start(session.config, dir.join("resumed"), EXCLUSIVE);
			expect((await resumed.run(resumeById(session))).sessionId).toBe(ID);

			const failure = await resumed.run({ op: "rewrite", contested: true }).then(
				done => `rewrote ${done.sessionId} ${done.error ?? ""}`,
				(err: unknown) => String(err),
			);

			expect(await exitAfterStop(resumed, failure, `Session ${ID} stops (contested)`)).toBe(1);
			expect(await resumed.waitedMs()).toBeLessThan(STOP_WAIT_MS);
			expect(fs.readdirSync(session.dir).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(session.file),
			]);
		},
		ROW_GUARD_MS,
	);

	it(
		"exits non-zero naming replaced when its file now holds another session",
		async () => {
			using dir = TempDir.createSync("@omp-exclusive-replaced-");
			const session = await fileSession(dir);
			await using resumed = await LeaseProcess.start(session.config, dir.join("resumed"), EXCLUSIVE);
			expect((await resumed.run(resumeById(session))).sessionId).toBe(ID);
			// Another writer puts another session over the file.
			const replacement = transcript("01a1f200-0000-7000-8000-0000000000d4", "another session", session.cwd);
			await Bun.write(session.file, replacement);

			const failure = await resumed.run({ op: "rewrite" }).then(
				done => `rewrote ${done.sessionId} ${done.error ?? ""}`,
				(err: unknown) => String(err),
			);

			expect(await exitAfterStop(resumed, failure, `Session ${ID} stops (replaced)`)).toBe(1);
			expect(await resumed.waitedMs()).toBeLessThan(STOP_WAIT_MS);
			expect(fs.readdirSync(session.dir).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(session.file),
			]);
			expect(await Bun.file(session.file).text()).toBe(replacement);
		},
		ROW_GUARD_MS,
	);

	/** What a resume that waits on another holder's file lease says on stderr when it starts to wait. */
	const WAIT_LINE = `Session ${ID} is held by another omp process; waiting up to 35 s for its lease to go`;

	// A launcher starts the next process on a session while the one before it is still ending (`--resume=<file>
	// --mode rpc`, with OMP_SESSION_EXCLUSIVE=1).
	it(
		"waits for a holder that ends within the wait, then resumes the session under its own id",
		async () => {
			using dir = TempDir.createSync("@omp-exclusive-wait-");
			const session = await fileSession(dir);
			await using holder = await LeaseProcess.start(session.config, dir.join("holder"));
			expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);
			const holderPid = holder.pid;

			await using resumed = await LeaseProcess.start(session.config, dir.join("resumed"), EXCLUSIVE);
			const resuming = resumed.run(resumeById(session));
			// The holder ends only once the resume says it waits on the holder's lease.
			const waiting = await resumed.stderrShows(WAIT_LINE);
			// Keep the holder live for the elapsed-wait assertion: real processes and kernel leases use real clocks.
			await Bun.sleep(2000);
			await holder[Symbol.asyncDispose]();
			const report = await resuming;
			const after = await resumed.run({ op: "append", text: "after the wait" });

			expect({
				waiting,
				error: report.error,
				sessionId: report.sessionId,
				sessionFile: report.sessionFile,
				sessionStartId: report.sessionStartId,
				waited: report.stderr?.includes(WAIT_LINE),
				waitedForHolder: (report.elapsedMs ?? 0) >= 1500,
				afterSessionId: after.sessionId,
				afterSessionFile: after.sessionFile,
			}).toEqual({
				waiting: true,
				error: undefined,
				sessionId: ID,
				sessionFile: session.file,
				sessionStartId: ID,
				waited: true,
				waitedForHolder: true,
				afterSessionId: ID,
				afterSessionFile: session.file,
			});
			expect(fs.readdirSync(session.dir).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(session.file),
			]);
			const content = await Bun.file(session.file).text();
			expect([
				content.includes(`held by ${holderPid}`),
				content.includes(`resumed by ${resumed.pid}`),
				content.includes("after the wait"),
			]).toEqual([true, true, true]);
		},
		ROW_GUARD_MS,
	);

	it(
		"exits non-zero naming open-elsewhere when the holder still holds the session after the wait, and writes nothing",
		async () => {
			using dir = TempDir.createSync("@omp-exclusive-wait-bound-");
			const session = await fileSession(dir);
			await using holder = await LeaseProcess.start(session.config, dir.join("holder"));
			expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);
			const before = await Bun.file(session.file).text();

			await using resumed = await LeaseProcess.start(session.config, dir.join("resumed"), EXCLUSIVE);
			const started = performance.now();
			const failure = await resumed.run(resumeById(session)).then(
				done => `resumed ${done.sessionId} ${done.error ?? ""}`,
				(err: unknown) => String(err),
			);

			expect(failure).toContain(WAIT_LINE);
			const stop = `Session ${ID} stops (open-elsewhere): another omp process holds it.`;
			expect(await exitAfterStop(resumed, failure, stop)).toBe(1);
			expect(performance.now() - started).toBeGreaterThanOrEqual(RESUME_WAIT_MS);
			expect(fs.readdirSync(session.dir).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(session.file),
			]);
			expect(await Bun.file(session.file).text()).toBe(before);
		},
		ROW_GUARD_MS,
	);

	it(
		"gives the session up when its manager closes while the claim waits, so the closed manager never takes it back",
		async () => {
			using dir = TempDir.createSync("@omp-exclusive-wait-close-");
			const session = await fileSession(dir);
			await using holder = await LeaseProcess.start(session.config, dir.join("holder"));
			expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);

			await using waiter = await LeaseProcess.start(session.config, dir.join("waiter"), EXCLUSIVE);
			const opened = await waiter.run({
				op: "openWaiting",
				file: session.file,
				sessionDir: session.dir,
				waitMs: RESUME_WAIT_MS,
			});
			await waiter.run({ op: "closeWaiting" });
			// The holder ends after the close, while the closed manager's claim would still be waiting.
			await holder[Symbol.asyncDispose]();
			const settled = await waiter.run({ op: "settleWaiting" });

			expect({ waiting: opened.waiting, heldAfterSettle: settled.held }).toEqual({
				waiting: true,
				heldAfterSettle: false,
			});
		},
		ROW_GUARD_MS,
	);

	it(
		"does not stop the process when its manager closes as the claim starts to wait and the wait is over before it looks again",
		async () => {
			using dir = TempDir.createSync("@omp-exclusive-wait-close-early-");
			const session = await fileSession(dir);
			await using holder = await LeaseProcess.start(session.config, dir.join("holder"));
			expect((await holder.run({ op: "hold", file: session.file, sessionDir: session.dir })).sessionId).toBe(ID);
			const before = await Bun.file(session.file).text();

			const waiter = await LeaseProcess.start(session.config, dir.join("waiter"), EXCLUSIVE);
			const opened = await waiter
				.run({ op: "openWaiting", file: session.file, sessionDir: session.dir, waitMs: 50, closeOnWait: true })
				.then(
					report => ({ waiting: report.waiting }),
					(err: unknown) => ({ error: String(err) }),
				);
			// The claim settles without stopping the process; the holder still holds the session.
			const settled = await waiter.run({ op: "settleWaiting" }).then(
				() => "settled",
				(err: unknown) => String(err),
			);
			await waiter[Symbol.asyncDispose]();
			const stderr = await waiter.stderr();

			expect({
				opened,
				settled,
				exitCode: await waiter.exited,
				stopped: stderr.includes(`Session ${ID} stops (`),
			}).toEqual({ opened: { waiting: true }, settled: "settled", exitCode: 0, stopped: false });
			expect(await Bun.file(session.file).text()).toBe(before);
		},
		ROW_GUARD_MS,
	);
});
