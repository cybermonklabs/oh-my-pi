/**
 * A session whose lease row another transaction keeps locked for longer than a write's fence, or a claim statement,
 * waits. The refused write changed nothing and says nothing of the owner, so the session keeps its id and its claim, and
 * the entries the write carried are sent again until they land or one lease expiry has passed. A claim whose wait passed
 * its bound reads whose row it is: a row that names its own store keeps the session, which then writes only once a
 * claim has succeeded. A held claim that lapses confirms again under the advisory lock before it writes, even when
 * a late heartbeat refreshed its row. PostgreSQL only, when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
	type SessionPersistenceNotice,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isSessionStoreOutage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	rejection,
	reserveWrapped,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

// These tests wait in real time on purpose: the lock, the fence's bound and the lease's age run on the database's clock,
// which no fake timer reaches.

const url = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ID = "01a1f100-0000-7000-8000-000000010c4a";
const CLOSE_HOST = path.join(import.meta.dir, "../fixtures/sql-session-lock-wait-close-host.ts");
/**
 * An expiry that a test can wait out: the entries a lock keeps out are sent again for this long. The claim lapses 5 s
 * after its last answered heartbeat, so the last sends of that time meet a lapsed claim: a send that then waited a whole
 * expiry of its own for a heartbeat would end past {@link WINDOW_END_MS}.
 */
const SHORT_WINDOW = { expiryMs: 8000, heartbeatMs: 3000 };
/** The latest end of a wait that starts with a write: one expiry, the last send's 2 s at its fence, and slack. */
const WINDOW_END_MS = SHORT_WINDOW.expiryMs + 5000;
/** An expiry a test can wait out, whose claim stays proven through a batch's refused write and its repair's, 2 s each. */
const BATCH_LEASE = { expiryMs: 8000, heartbeatMs: 1000 };
/** Longer than one send behind a lock and the pause after it: 2 s at the write's fence, then 250 ms. */
const RESEND_CYCLE_MS = 2500;
const HOUR_MS = 60 * 60 * 1000;
const LOCK_TIMEOUT = { cause: { errno: "55P03" } };
const TEXT = "behind the lock";

function sessionFile(db: LeaseDb, id = ID): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

async function occurrences(db: LeaseDb, file: string, text: string): Promise<number> {
	return ((await db.row(file))?.content ?? "").split(text).length - 1;
}

/** `promise`'s outcome, or what a wait of 60 s for it says. */
async function settled(promise: Promise<unknown>): Promise<unknown> {
	return Promise.race([
		promise.then(
			() => "done",
			(error: unknown) => error,
		),
		Bun.sleep(60_000).then(() => "still waiting"),
	]);
}

/** Lock the session's lease row on another connection for `ms`; `goneAt` is set just before the lock goes. */
async function lockedFor(db: LeaseDb, ms: number, id = ID): Promise<{ gone: Promise<void>; goneAt: number }> {
	const unlock = await db.lockLeaseRow(id);
	const lock = { gone: Promise.resolve(), goneAt: Number.POSITIVE_INFINITY };
	lock.gone = Bun.sleep(ms).then(() => {
		lock.goneAt = performance.now();
		return unlock();
	});
	return lock;
}

/** Query text is truncated before a batched fence; exclude only the heartbeat's short, standalone UPDATE. */
async function refusedOnce(db: LeaseDb): Promise<void> {
	const waiting = async (): Promise<boolean> =>
		(
			await db.sql(
				"SELECT pid FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock' " +
					"AND datname = current_database() AND pid <> pg_backend_pid() AND query !~ '^UPDATE '",
			)
		).length > 0;
	await until(waiting, 10_000, { what: "a write's fence to wait for the lease row", pollMs: 5 });
	await until(async () => !(await waiting()), 10_000, { what: "that fence to give up", pollMs: 5 });
}

/** Session {@link ID} resumed as its owner, with what it reports from now on. */
async function resumed(
	db: LeaseDb,
	lease = STILL,
	wrap?: (client: SqlSessionStorageClient) => SqlSessionStorageClient,
) {
	const storage = await db.open({ lease, wrap });
	const file = sessionFile(db);
	await storage.writeText(file, transcript(ID, "original user turn"));
	return { file, storage, ...(await opened(storage, file)) };
}

async function opened(storage: SqlSessionStorage, file: string) {
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	const errors: Error[] = [];
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceError(error => errors.push(error));
	manager.onPersistenceNotice(notice => notices.push(notice));
	await manager.claimOpenedSession({});
	await manager.flush();
	return { manager, errors, notices };
}

/** Another session of the same store saves a turn and closes, which sends what the store refused of other sessions. */
async function anotherSessionSaves(db: LeaseDb, storage: SqlSessionStorage): Promise<void> {
	const other = SessionManager.create(db.dir.path(), path.dirname(sessionFile(db)), storage, {
		suppressBreadcrumb: true,
	});
	other.appendMessage(createAssistantMessage("another session's turn"));
	await other.flush();
	await other.close();
}

/** Counts the lease checks a store sends for the sessions it claimed: one for each write that reaches the database. */
function countLeaseChecks(db: LeaseDb) {
	const check = new RegExp(`${db.leaseTable} WHERE session_id = .* AND holder = .* FOR SHARE`);
	let sent = 0;
	const watch = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (check.test(query)) sent++;
			return connection.unsafe(query, values);
		},
	});
	return {
		wrap: (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(connection => callback(watch(connection))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, watch),
		}),
		sent: () => sent,
	};
}

/** A client wrapper that counts the heartbeat updates the server has answered, in transactions and reserved connections. */
function countBeats(db: LeaseDb) {
	const beat = new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at = `);
	let answered = 0;
	const watch = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const answer = await connection.unsafe(query, values);
			if (beat.test(query)) answered++;
			return answer;
		},
	});
	return {
		wrap: (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback => client.transaction(connection => callback(watch(connection))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, watch),
		}),
		answered: () => answered,
	};
}

/** Resolves with the end of the next retry on `storage`, which its session names when a first refusal starts it. */
function retryStarted(storage: SqlSessionStorage): Promise<number> {
	const started = Promise.withResolvers<number>();
	const bound = storage.boundLeaseWait;
	const watched: Pick<SessionStorage, "boundLeaseWait"> = storage;
	watched.boundLeaseWait = (file, end) => {
		bound?.(file, end);
		if (end !== undefined) started.resolve(end);
	};
	return started.promise;
}

function editStoredTurn(manager: SessionManager, text: string): void {
	const turn = manager.getEntries().find(entry => entry.id === "m1");
	if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected the stored user turn");
	(turn.message as UserMessage).content = text;
}

/** Wait until the last heartbeat of the session's lease row is more than `ms` old on the database clock. */
async function rowOlderThan(db: LeaseDb, ms: number): Promise<void> {
	await until(async () => ((await db.leases(ID))[0]?.ageMs ?? 0) > ms, 15_000, {
		what: `the lease row to be over ${ms} ms old`,
	});
}

/** A store that holds no claim on the session. At the closed gate its write stops in its transaction, admitted. */
async function openOlderWriter(db: LeaseDb, lease = STILL): Promise<{ older: SqlSessionStorage; gate: GatedClient }> {
	const foreignFence = new RegExp(`FROM (?:"[^"]+"\\.)?${db.leaseTable} WHERE session_id = .* AND holder <> `);
	let gate: GatedClient | undefined;
	const older = await db.open({
		lease,
		wrap: client => {
			gate = gatedClient(client, foreignFence);
			return gate.client;
		},
	});
	if (!gate) throw new Error("the older writer's client was not gated");
	return { older, gate };
}

describe.skipIf(!url)("a close behind a lock of its session's lease row", () => {
	// One observation for both cases: what the close saved, and what the session reported by its end.
	async function closedAfterTheLock() {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, manager, errors, notices } = await resumed(db);
		const unlock = await db.lockLeaseRow(ID);
		try {
			manager.appendMessage(userTurn(TEXT));
			await refusedOnce(db);
		} finally {
			await unlock();
		}
		const closed = await settled(manager.close());
		return {
			saved: {
				closed,
				stored: await occurrences(db, file, TEXT),
				held: manager.holdsTranscript(),
				id: manager.getSessionId(),
				notices,
			},
			reported: { errors, failure: manager.getPersistenceFailure() },
		};
	}

	it("stores the entry a lock refused once, with no other entry after it, under the same id", async () => {
		const { saved } = await closedAfterTheLock();
		expect(saved).toEqual({ closed: "done", stored: 1, held: false, id: ID, notices: [] });
	}, 90_000);

	// If this regresses, a session whose every entry is stored says that it could not be saved.
	it("reports no failure of the entry it stored", async () => {
		const { reported } = await closedAfterTheLock();
		expect(reported).toEqual({ errors: [], failure: undefined });
	}, 90_000);

	for (const holdMs of [3000, 5000]) {
		for (const refusedFirst of [false, true]) {
			if (refusedFirst && holdMs < 5000) continue;
			const when = refusedFirst ? "after the lock refused its entry once" : "while its entry waits for the lock";
			it(`waits for a ${holdMs / 1000} s lock, called ${when}, and stores the entry once`, async () => {
				await using db = await openLeaseDb("postgres", url ?? "");
				const { file, manager, errors, notices } = await resumed(db);
				const lock = await lockedFor(db, holdMs);
				let closed: unknown;
				let closedAt = Number.NaN;
				try {
					manager.appendMessage(userTurn(TEXT));
					if (refusedFirst) await refusedOnce(db);
					closed = await settled(manager.close());
					closedAt = performance.now();
				} finally {
					await lock.gone;
				}
				expect({
					closed,
					afterTheLock: closedAt >= lock.goneAt,
					stored: await occurrences(db, file, TEXT),
					id: manager.getSessionId(),
					notices,
				}).toEqual({ closed: "done", afterTheLock: true, stored: 1, id: ID, notices: [] });
				expect({ errors, failure: manager.getPersistenceFailure() }).toEqual({ errors: [], failure: undefined });
			}, 90_000);
		}
	}

	it("rejects with the lock's timeout once the lock outlasts one lease expiry, and keeps the transcript until another session's write sends it", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, storage, manager, errors, notices } = await resumed(db, SHORT_WINDOW);
		const unlock = await db.lockLeaseRow(ID);
		let closed: unknown;
		let startedAt = Number.NaN;
		let closedAt = Number.NaN;
		try {
			startedAt = performance.now();
			manager.appendMessage(userTurn(TEXT));
			await refusedOnce(db);
			closed = await settled(manager.close());
			closedAt = performance.now();
		} finally {
			await unlock();
		}
		expect(closed).toMatchObject(LOCK_TIMEOUT);
		expect({
			afterOneExpiry: closedAt - startedAt >= SHORT_WINDOW.expiryMs,
			withinOneWindow: closedAt - startedAt < WINDOW_END_MS,
			held: manager.holdsTranscript(),
			reported: errors.length,
			id: manager.getSessionId(),
			notices,
		}).toEqual({ afterOneExpiry: true, withinOneWindow: true, held: true, reported: 1, id: ID, notices: [] });
		await anotherSessionSaves(db, storage);
		expect({ stored: await occurrences(db, file, TEXT), held: manager.holdsTranscript() }).toEqual({
			stored: 1,
			held: false,
		});
	}, 120_000);

	it("keeps a process alive whose only work left is that close, until the entry lands", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const file = sessionFile(db);
		const seeder = await db.open({ claims: false });
		await seeder.writeText(file, transcript(ID, "original user turn"));
		await seeder.drain();
		const signal = db.dir.join("go");
		const child = Bun.spawn([process.execPath, CLOSE_HOST], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				OMP_LOCK_WAIT_HOST: JSON.stringify({
					url: db.dsn,
					table: db.table,
					leaseTable: db.leaseTable,
					file,
					signal,
					text: TEXT,
				}),
			},
		});
		const output = new Response(child.stdout).text();
		const problems = new Response(child.stderr).text();
		let exit: unknown;
		try {
			await until(() => fs.existsSync(`${signal}.ready`), 30_000, { what: "the child to own the session" });
			const lock = await lockedFor(db, 5000);
			try {
				await Bun.write(signal, "");
			} finally {
				await lock.gone;
			}
			exit = await Promise.race([child.exited, Bun.sleep(30_000).then(() => "still running")]);
		} finally {
			child.kill();
		}
		expect({
			exit,
			output: (await output).trim(),
			problems: exit === 0 ? "" : await problems,
			stored: await occurrences(db, file, TEXT),
		}).toEqual({ exit: 0, output: "closed", problems: "", stored: 1 });
	}, 90_000);
});

describe.skipIf(!url)("a live session's write behind a lock of its lease row", () => {
	it("lands an entry once after a 3 s lock with no other call, and reports no failure then or at its close", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, manager, errors, notices } = await resumed(db);
		const holders = (await db.leases(ID)).map(lease => lease.holder);
		const lock = await lockedFor(db, 3000);
		try {
			manager.appendMessage(userTurn(TEXT));
		} finally {
			await lock.gone;
		}
		await until(async () => (await occurrences(db, file, TEXT)) > 0, 15_000).catch(() => undefined);
		const landed = {
			stored: await occurrences(db, file, TEXT),
			failure: manager.getPersistenceFailure(),
			holders: (await db.leases(ID)).map(lease => lease.holder),
		};
		const closed = await settled(manager.close());
		expect({
			...landed,
			closed,
			storedAtClose: await occurrences(db, file, TEXT),
			errors,
			failureAtClose: manager.getPersistenceFailure(),
			id: manager.getSessionId(),
			notices,
		}).toEqual({
			stored: 1,
			failure: undefined,
			holders,
			closed: "done",
			storedAtClose: 1,
			errors: [],
			failureAtClose: undefined,
			id: ID,
			notices: [],
		});
	}, 60_000);

	it("resolves a flush called behind a 5 s lock once the entry has landed", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, manager, errors, notices } = await resumed(db);
		const lock = await lockedFor(db, 5000);
		let flushed: unknown;
		let stored = Number.NaN;
		try {
			manager.appendMessage(userTurn(TEXT));
			flushed = await settled(manager.flush());
			stored = await occurrences(db, file, TEXT);
		} finally {
			await lock.gone;
		}
		expect({ flushed, stored, errors, id: manager.getSessionId(), notices }).toEqual({
			flushed: "done",
			stored: 1,
			errors: [],
			id: ID,
			notices: [],
		});
		await manager.close();
	}, 90_000);

	it("reports a lock that outlasts one lease expiry once, keeps the id and the entry, and lands it with the next entry", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, manager, errors, notices } = await resumed(db, SHORT_WINDOW);
		const unlock = await db.lockLeaseRow(ID);
		let early = Number.NaN;
		let startedAt = Number.NaN;
		let flushed: unknown;
		let reportedAt = Number.NaN;
		try {
			manager.onPersistenceError(() => {
				reportedAt = performance.now();
			});
			startedAt = performance.now();
			manager.appendMessage(userTurn(TEXT));
			await refusedOnce(db);
			early = errors.length;
			flushed = await settled(manager.flush());
		} finally {
			await unlock();
		}
		expect(flushed).toMatchObject(LOCK_TIMEOUT);
		expect(manager.getPersistenceFailure()).toMatchObject(LOCK_TIMEOUT);
		expect({
			early,
			reported: errors.length,
			afterOneExpiry: reportedAt - startedAt >= SHORT_WINDOW.expiryMs,
			withinOneWindow: reportedAt - startedAt < WINDOW_END_MS,
			inMemory: JSON.stringify(manager.getEntries()).split(TEXT).length - 1,
			id: manager.getSessionId(),
			notices,
		}).toEqual({
			early: 0,
			reported: 1,
			afterOneExpiry: true,
			withinOneWindow: true,
			inMemory: 1,
			id: ID,
			notices: [],
		});

		manager.appendMessage(userTurn("after the lock"));
		await manager.flush();
		const closed = await settled(manager.close());
		// The store hands a refused append's timeout back once more when it is drained, after the entry has landed.
		expect({
			closed,
			stored: [await occurrences(db, file, TEXT), await occurrences(db, file, "after the lock")],
			reported: errors.length,
			failure: manager.getPersistenceFailure(),
		}).toEqual({ closed: "done", stored: [1, 1], reported: 1, failure: undefined });
	}, 120_000);

	// If this regresses, a session that has reported the loss goes on asking a locked database every few seconds, or
	// stores the entry by itself after the user was told that it is not saved.
	it("sends nothing after it reported a lock past one lease expiry, also once the lock is gone, until the next entry", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const checks = countLeaseChecks(db);
		const { file, manager, errors, notices } = await resumed(db, SHORT_WINDOW, checks.wrap);
		const unlock = await db.lockLeaseRow(ID);
		let flushed: unknown;
		let atReport = Number.NaN;
		let atUnlock = Number.NaN;
		try {
			manager.appendMessage(userTurn(TEXT));
			flushed = await settled(manager.flush());
			atReport = checks.sent();
			await Bun.sleep(2 * RESEND_CYCLE_MS);
			atUnlock = checks.sent();
		} finally {
			await unlock();
		}
		// A heartbeat that lands shows that the store's own connection passes the row again.
		await until(async () => ((await db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) < RESEND_CYCLE_MS, 15_000, {
			what: "a heartbeat after the lock",
		});
		await Bun.sleep(RESEND_CYCLE_MS);
		expect(flushed).toMatchObject(LOCK_TIMEOUT);
		expect({
			sentWhileLocked: atUnlock - atReport,
			sentAfterwards: checks.sent() - atUnlock,
			stored: await occurrences(db, file, TEXT),
			inMemory: JSON.stringify(manager.getEntries()).split(TEXT).length - 1,
			reported: errors.length,
			id: manager.getSessionId(),
			notices,
		}).toEqual({
			sentWhileLocked: 0,
			sentAfterwards: 0,
			stored: 0,
			inMemory: 1,
			reported: 1,
			id: ID,
			notices: [],
		});
		manager.appendMessage(userTurn("after the lock"));
		await manager.flush();
		expect([await occurrences(db, file, TEXT), await occurrences(db, file, "after the lock")]).toEqual([1, 1]);
		await manager.close();
	}, 120_000);

	it("publishes a new session's first entry once after a 5 s lock", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const storage = await db.open({ lease: STILL });
		const manager = SessionManager.create(db.dir.path(), path.dirname(sessionFile(db)), storage, {
			suppressBreadcrumb: true,
		});
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const id = manager.getSessionId();
		const file = manager.getSessionFile() ?? "";
		const release = await storage.acquireSessionClaim?.(id, file);
		const lock = await lockedFor(db, 5000, id);
		let flushed: unknown;
		try {
			manager.appendMessage(createAssistantMessage(TEXT));
			flushed = await settled(manager.flush());
		} finally {
			await lock.gone;
		}
		expect({
			flushed,
			stored: await occurrences(db, file, TEXT),
			errors,
			id: manager.getSessionId(),
			paths: await db.paths(),
		}).toEqual({ flushed: "done", stored: 1, errors: [], id, paths: [file] });
		await manager.close();
		release?.();
	}, 90_000);

	it("stores an edit a lock refused and the entry appended behind it once the lock has gone", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, manager, notices } = await resumed(db);
		const turn = manager.getEntries().find(entry => entry.id === "m1");
		if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected the stored user turn");
		const unlock = await db.lockLeaseRow(ID);
		try {
			(turn.message as UserMessage).content = "edited user turn";
			expect(await rejection(manager.rewriteEntries())).toMatchObject(LOCK_TIMEOUT);
			manager.appendMessage(userTurn(TEXT));
			await refusedOnce(db);
		} finally {
			await unlock();
		}
		const flushed = await settled(manager.flush());
		expect({
			flushed,
			edited: await occurrences(db, file, "edited user turn"),
			original: await occurrences(db, file, "original user turn"),
			stored: await occurrences(db, file, TEXT),
			failure: manager.getPersistenceFailure(),
			id: manager.getSessionId(),
			notices,
		}).toEqual({ flushed: "done", edited: 1, original: 0, stored: 1, failure: undefined, id: ID, notices: [] });
		await manager.close();
	}, 90_000);

	it("settles an atomic append called while an earlier entry waits for the lock once a 5 s lock has gone, every entry stored once", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, manager, errors, notices } = await resumed(db);
		const lock = await lockedFor(db, 5000);
		let batch: unknown;
		try {
			manager.appendMessage(userTurn(TEXT));
			await refusedOnce(db);
			batch = await settled(
				manager.appendEntriesAtomically(() => manager.appendMessage(userTurn("staged in the batch"))),
			);
		} finally {
			await lock.gone;
		}
		expect({
			batch,
			stored: await occurrences(db, file, TEXT),
			staged: await occurrences(db, file, "staged in the batch"),
			errors,
			id: manager.getSessionId(),
			notices,
		}).toEqual({ batch: "done", stored: 1, staged: 1, errors: [], id: ID, notices: [] });
		await manager.close();
	}, 90_000);

	it("sends an atomic append that a lock refused no second time, and reports it indeterminate when the lock keeps its repair out too", async () => {
		// If this regresses, a batch whose caller was told that it failed lands once the lock has gone.
		await using db = await openLeaseDb("postgres", url ?? "");
		const checks = countLeaseChecks(db);
		const { file, manager, errors, notices } = await resumed(db, BATCH_LEASE, checks.wrap);
		const before = checks.sent();
		const unlock = await db.lockLeaseRow(ID);
		let batch: unknown;
		try {
			batch = await settled(
				manager.appendEntriesAtomically(() => manager.appendMessage(userTurn("staged in the batch"))),
			);
		} finally {
			await unlock();
		}
		// An ordinary entry would be sent again within 250 ms.
		await Bun.sleep(1000);
		expect(batch).toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect(batch).toMatchObject({ operationError: LOCK_TIMEOUT });
		// The batch's own write and the repair without it: each makes one lease check.
		expect({
			sent: checks.sent() - before,
			stored: await occurrences(db, file, "staged in the batch"),
			inMemory: JSON.stringify(manager.getEntries()).includes("staged in the batch"),
			reported: errors.length,
			id: manager.getSessionId(),
			notices,
		}).toEqual({ sent: 2, stored: 0, inMemory: false, reported: 1, id: ID, notices: [] });

		manager.appendMessage(userTurn("after the lock"));
		await manager.flush();
		await manager.recoverPersistenceFromCurrentState();
		expect({
			staged: await occurrences(db, file, "staged in the batch"),
			next: await occurrences(db, file, "after the lock"),
			failure: manager.getPersistenceFailure(),
		}).toEqual({ staged: 0, next: 1, failure: undefined });
		await manager.close();
	}, 60_000);

	it("reports an atomic append indeterminate when its first pass is stored and a lock refuses the pass after it", async () => {
		// If this regresses, the caller takes a batch that the session file still holds for one that wrote nothing.
		// Vibe mode ends its workers on this error alone.
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, storage, manager } = await resumed(db, BATCH_LEASE);
		const firstPass = Promise.withResolvers<void>();
		const goOn = Promise.withResolvers<void>();
		const write = storage.writeLinesAtomic.bind(storage);
		let passes = 0;
		storage.writeLinesAtomic = async (target, lines, options) => {
			const pass = ++passes;
			await write(target, lines, options);
			if (pass > 1) return;
			firstPass.resolve();
			await goOn.promise;
		};
		const staged = settled(
			manager.appendEntriesAtomically(() => manager.appendMessage(userTurn("staged in the batch"))),
		);
		await Promise.race([firstPass.promise, staged]);
		const inFirstPass = await occurrences(db, file, "staged in the batch");
		manager.appendMessage(userTurn(TEXT));
		const unlock = await db.lockLeaseRow(ID);
		let batch: unknown;
		try {
			goOn.resolve();
			batch = await staged;
		} finally {
			await unlock();
		}
		expect(batch).toBeInstanceOf(SessionPersistenceIndeterminateError);
		const entries = JSON.stringify(manager.getEntries());
		expect({
			inFirstPass,
			stillStored: await occurrences(db, file, "staged in the batch"),
			staged: entries.includes("staged in the batch"),
			kept: entries.includes(TEXT),
		}).toEqual({ inFirstPass: 1, stillStored: 1, staged: false, kept: true });

		await manager.recoverPersistenceFromCurrentState();
		expect({
			staged: await occurrences(db, file, "staged in the batch"),
			stored: await occurrences(db, file, TEXT),
			failure: manager.getPersistenceFailure(),
		}).toEqual({ staged: 0, stored: 1, failure: undefined });
		await manager.close();
	}, 60_000);

	it("announces an entry recorded during a refused atomic append in its own session, and not in the next one", async () => {
		// If this regresses, the next session's collab guests get an entry of the session the host left.
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, storage, manager } = await resumed(db);
		const announced: string[] = [];
		manager.onEntryAppended = entry => announced.push(entry.id);
		const started = Promise.withResolvers<void>();
		const write = storage.writeLinesAtomic.bind(storage);
		const unlock = await db.lockLeaseRow(ID);
		let writes = 0;
		storage.writeLinesAtomic = async (target, lines, options) => {
			const first = ++writes === 1;
			started.resolve();
			try {
				await write(target, lines, options);
			} finally {
				// The lock refuses the batch and is gone for the repair after it.
				if (first) await unlock();
			}
		};
		const staged = settled(
			manager.appendEntriesAtomically(() => manager.appendMessage(userTurn("staged in the batch"))),
		);
		await Promise.race([started.promise, staged]);
		const kept = manager.appendMessage(userTurn(TEXT));
		const batch = await staged;
		expect(batch).toMatchObject(LOCK_TIMEOUT);
		expect(batch).not.toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect({
			writes,
			staged: await occurrences(db, file, "staged in the batch"),
			stored: await occurrences(db, file, TEXT),
			announced,
		}).toEqual({ writes: 2, staged: 0, stored: 1, announced: [kept] });

		await manager.newSession();
		const announcedNext: string[] = [];
		manager.onEntryAppended = entry => announcedNext.push(entry.id);
		const next = await manager.appendEntriesAtomically(() => manager.appendMessage(userTurn("the next session's")));
		expect({ announced, announcedNext }).toEqual({ announced: [kept], announcedNext: [next] });
		await manager.close();
	}, 60_000);

	it("reports an atomic append indeterminate once the lock outlasts the earlier entry's one lease expiry, stages nothing of it and keeps that entry", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, manager, errors, notices } = await resumed(db, SHORT_WINDOW);
		const unlock = await db.lockLeaseRow(ID);
		let batch: unknown;
		let waitedMs = Number.NaN;
		try {
			const startedAt = performance.now();
			manager.appendMessage(userTurn(TEXT));
			batch = await settled(
				manager.appendEntriesAtomically(() => manager.appendMessage(userTurn("staged in the batch"))),
			);
			waitedMs = performance.now() - startedAt;
		} finally {
			await unlock();
		}
		expect(batch).toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect(batch).toMatchObject({ operationError: LOCK_TIMEOUT });
		const entries = JSON.stringify(manager.getEntries());
		expect({
			afterOneExpiry: waitedMs >= SHORT_WINDOW.expiryMs,
			// The repair after the entry's last send waits 2 s more at its own lease check.
			withinOneWindow: waitedMs < WINDOW_END_MS + 2000,
			kept: entries.includes(TEXT),
			staged: entries.includes("staged in the batch"),
			reported: errors.length,
		}).toEqual({
			afterOneExpiry: true,
			withinOneWindow: true,
			kept: true,
			staged: false,
			reported: 1,
		});
		manager.appendMessage(userTurn("after the lock"));
		await manager.flush();
		expect({
			stored: await occurrences(db, file, TEXT),
			staged: await occurrences(db, file, "staged in the batch"),
			next: await occurrences(db, file, "after the lock"),
			id: manager.getSessionId(),
			notices,
		}).toEqual({ stored: 1, staged: 0, next: 1, id: ID, notices: [] });

		// The refused batch leaves the earlier entry's ended wait to no later entry: this one is sent again by itself.
		const lock = await lockedFor(db, 3000);
		try {
			manager.appendMessage(userTurn("behind a second lock"));
		} finally {
			await lock.gone;
		}
		await until(async () => (await occurrences(db, file, "behind a second lock")) > 0, 15_000);
		await manager.recoverPersistenceFromCurrentState();
		expect(manager.getPersistenceFailure()).toBeUndefined();
		await manager.close();
	}, 120_000);

	// The retry ends 3.5 s after the first write began. The lock refuses that write after 2 s, and the write after it
	// waits 2 s more at its own fence, so it settles past that end.
	const ENDS_DURING_THE_NEXT_WRITE = { expiryMs: 3500, heartbeatMs: 500 };
	const LATE = "written after the first refusal";

	for (const next of ["entry", "whole rewrite"] as const) {
		it(`starts no send of its own once the next ${next} has waited past the end of the retry, and stores what it owes with a later write`, async () => {
			await using db = await openLeaseDb("postgres", url ?? "");
			const checks = countLeaseChecks(db);
			const { file, storage, manager, errors, notices } = await resumed(db, ENDS_DURING_THE_NEXT_WRITE, checks.wrap);
			const retry = retryStarted(storage);
			const before = checks.sent();
			const unlock = await db.lockLeaseRow(ID);
			let flushed: unknown;
			let pastTheEnd = false;
			try {
				manager.appendMessage(userTurn(TEXT));
				const end = await retry;
				// The refusal has settled once the event loop turns. The session sends again 250 ms after it.
				await setImmediate();
				if (next === "entry") manager.appendMessage(userTurn(LATE));
				else {
					editStoredTurn(manager, LATE);
					// The refusal ended the append writer. The first rewrite only closes it, and rejects with that refusal.
					expect(await rejection(manager.rewriteEntries())).toMatchObject(LOCK_TIMEOUT);
					void manager.rewriteEntries().catch(() => undefined);
				}
				flushed = await settled(manager.flush());
				pastTheEnd = performance.now() > end;
			} finally {
				await unlock();
			}
			expect(flushed).toMatchObject(LOCK_TIMEOUT);
			expect({
				pastTheEnd,
				sent: checks.sent() - before,
				stored: await occurrences(db, file, TEXT),
				inMemory: JSON.stringify(manager.getEntries()).split(TEXT).length - 1,
				reported: errors.length,
				id: manager.getSessionId(),
				notices,
			}).toEqual({ pastTheEnd: true, sent: 2, stored: 0, inMemory: 1, reported: 1, id: ID, notices: [] });

			manager.appendMessage(userTurn("after the lock"));
			await manager.flush();
			expect({
				stored: [
					await occurrences(db, file, TEXT),
					await occurrences(db, file, LATE),
					await occurrences(db, file, "after the lock"),
				],
				failure: manager.getPersistenceFailure(),
				id: manager.getSessionId(),
				notices,
			}).toEqual({ stored: [1, 1, 1], failure: undefined, id: ID, notices: [] });
			await manager.close();
		}, 60_000);
	}

	it("keeps a refused atomic append out of a whole rewrite made behind the same lock, and stores that rewrite's edit without it", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const { file, manager, errors, notices } = await resumed(db, BATCH_LEASE);
		const unlock = await db.lockLeaseRow(ID);
		let batch: unknown;
		try {
			batch = await settled(
				manager.appendEntriesAtomically(() => manager.appendMessage(userTurn("staged in the batch"))),
			);
			editStoredTurn(manager, LATE);
			expect(await rejection(manager.rewriteEntries())).toBe(batch);
		} finally {
			await unlock();
		}
		expect(batch).toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect({
			staged: JSON.stringify(manager.getEntries()).includes("staged in the batch"),
			reported: errors.length,
		}).toEqual({ staged: false, reported: 1 });

		manager.appendMessage(userTurn("after the lock"));
		await manager.flush();
		await manager.recoverPersistenceFromCurrentState();
		expect({
			staged: await occurrences(db, file, "staged in the batch"),
			edited: await occurrences(db, file, LATE),
			next: await occurrences(db, file, "after the lock"),
			failure: manager.getPersistenceFailure(),
			id: manager.getSessionId(),
			notices,
		}).toEqual({ staged: 0, edited: 1, next: 1, failure: undefined, id: ID, notices: [] });
		await manager.close();
	}, 60_000);

	it("waits at one lease check alone when a lock meets the swap of a staged rewrite, and leaves none of its staged parts", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const checks = countLeaseChecks(db);
		let staged = false;
		let unlock: (() => Promise<void>) | undefined;
		const lockBehindStaging = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query, values) {
				const answer = await connection.unsafe(query, values);
				if (query.startsWith("INSERT INTO ") && values?.some(value => String(value).includes("#staging-"))) {
					staged = true;
				} else if (staged && query === "COMMIT") {
					staged = false;
					unlock = await db.lockLeaseRow(ID);
				}
				return answer;
			},
		});
		const storage = await db.open({
			lease: STILL,
			wrap: client =>
				checks.wrap({
					options: client.options,
					unsafe: (query, values) => client.unsafe(query, values),
					transaction: callback => client.transaction(callback),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, lockBehindStaging),
				}),
		});
		const file = sessionFile(db);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "original user turn"));
		await storage.drain();
		const before = checks.sent();
		let refused: unknown;
		try {
			refused = await settled(storage.writeLinesAtomic(file, [transcript(ID, "staged before the lock")]));
		} finally {
			await unlock?.();
		}
		expect(refused).toMatchObject(LOCK_TIMEOUT);
		const parts = await db.sql(`SELECT path FROM ${db.table}_parts`);
		expect({
			checks: checks.sent() - before,
			left: parts.filter(part => String(part.path).includes("#staging-")),
			stored: (await db.row(file))?.content,
		}).toEqual({ checks: 2, left: [], stored: transcript(ID, "original user turn") });
		release?.();
	}, 30_000);

	// If this regresses, the session is told that its entry is saved, and the older write then erases it.
	it("writes nothing under a claim that lapsed behind the lock while an older write without a claim is open, whose heartbeats leave its row lapsed, and stores the entry once after it", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const lease = { expiryMs: 6000, heartbeatMs: 500 };
		const beats = countBeats(db);
		const { file, storage, manager, notices } = await resumed(db, lease, beats.wrap);
		// This store claims nothing, so its heartbeat interval only sets how long the server lets its open write idle.
		const { older, gate } = await openOlderWriter(db, { ...lease, heartbeatMs: 1 });
		const row = async () => (await db.leases(ID)).map(({ holder, ageMs }) => ({ holder, fresh: ageMs < 2000 }));
		const [held] = await db.leases(ID);
		let olderWrite: Promise<unknown> = Promise.resolve();
		try {
			const unlock = await db.lockLeaseRow(ID);
			try {
				// The claim is still proven, and lapses while the entry waits 2 s at its fence.
				await rowOlderThan(db, 4300);
				const retry = retryStarted(storage);
				manager.appendMessage(userTurn(TEXT));
				await rowOlderThan(db, lease.expiryMs);
				gate.close();
				olderWrite = settled(older.writeText(file, transcript(ID, "older write without a claim")));
				await gate.paused();
				await retry;
			} finally {
				await unlock();
			}
			// Heartbeats reach the row but leave it lapsed: the older write holds the session's lock.
			const answered = beats.answered();
			await until(() => beats.answered() >= answered + 2, 5000, { what: "two heartbeats to be answered" });
			// The session sends the entry again every 250 ms. An entry that no lock refuses is stored well before 1.5 s.
			await until(async () => (await occurrences(db, file, TEXT)) > 0, 1500).catch(() => undefined);
			expect({
				stored: (await db.row(file))?.content,
				row: await row(),
				lost: storage.sessionClaimLost?.(ID),
			}).toEqual({
				stored: transcript(ID, "original user turn"),
				row: [{ holder: held?.holder, fresh: false }],
				lost: false,
			});

			gate.open();
			expect(await olderWrite).toBe("done");
			expect({
				flushed: await settled(manager.flush()),
				stored: await occurrences(db, file, TEXT),
				id: manager.getSessionId(),
				paths: await db.paths(),
				notices,
				lost: storage.sessionClaimLost?.(ID),
			}).toEqual({ flushed: "done", stored: 1, id: ID, paths: [file], notices: [], lost: false });
			await manager.close();
		} finally {
			gate.open();
			await olderWrite;
		}
	}, 60_000);

	// A full write and an append check their lease in different round trips.
	for (const kind of ["full write", "append"] as const) {
		it(`refuses for now a ${kind} whose claim lapsed while its lease check waited, when an older write without a claim was let through meanwhile`, async () => {
			await using db = await openLeaseDb("postgres", url ?? "");
			const lease = { expiryMs: 4000, heartbeatMs: 500 };
			const storage = await db.open({ lease });
			const file = sessionFile(db);
			const release = await storage.acquireSessionClaim?.(ID, file);
			await storage.writeText(file, transcript(ID, "original user turn"));
			await storage.drain();
			const { older, gate } = await openOlderWriter(db, { ...lease, heartbeatMs: 1 });
			const writer = storage.openWriter(file);
			let olderWrite: Promise<unknown> = Promise.resolve();
			let newerWrite: unknown;
			let storedMeanwhile: string | undefined;
			try {
				const unlock = await db.lockLeaseRow(ID);
				let writing: Promise<unknown>;
				try {
					await rowOlderThan(db, 2700);
					writing = settled(
						kind === "append"
							? writer.append('{"type":"late","id":"l1"}\n')
							: storage.writeText(file, transcript(ID, "newer write under the claim")),
					);
					await rowOlderThan(db, lease.expiryMs);
					gate.close();
					olderWrite = settled(older.writeText(file, transcript(ID, "older write without a claim")));
					await gate.paused();
				} finally {
					await unlock();
				}
				newerWrite = await writing;
				storedMeanwhile = (await db.row(file))?.content;
			} finally {
				gate.open();
				await olderWrite;
			}
			expect({
				refusedForNow: isSessionStoreOutage(newerWrite),
				lost: storage.sessionClaimLost?.(ID),
				storedMeanwhile,
				olderWrite: await olderWrite,
			}).toEqual({
				refusedForNow: true,
				lost: false,
				storedMeanwhile: transcript(ID, "original user turn"),
				olderWrite: "done",
			});
			await writer.close().catch(() => undefined);
			await storage.writeText(file, transcript(ID, "newer write under the claim"));
			expect((await db.row(file))?.content).toBe(transcript(ID, "newer write under the claim"));
			release?.();
		}, 60_000);
	}
});

describe.skipIf(!url)("a claim whose wait for a lock of its own lease row passed its bound", () => {
	const LEASE = { expiryMs: 60_000, heartbeatMs: 1000 };

	/**
	 * The store's own row of {@link ID}, left by a release that gave up behind the lock this returns the end of.
	 * `whileHeld` runs before that release.
	 */
	async function ownRowLeftLocked(
		db: LeaseDb,
		storage: SqlSessionStorage,
		ageMs: number,
		whileHeld?: () => Promise<void>,
	) {
		const file = sessionFile(db);
		const release = await storage.acquireSessionClaim?.(ID, file);
		await storage.writeText(file, transcript(ID, "original user turn"));
		await storage.drain();
		await whileHeld?.();
		const unlock = await db.lockLeaseRow(ID);
		release?.();
		await storage.drain();
		if (ageMs === 0) return { file, unlock };
		await unlock();
		await db.ageLease(ID, ageMs);
		return { file, unlock: await db.lockLeaseRow(ID) };
	}

	for (const { age, ageMs, held } of [
		{ age: "fresh", ageMs: 0, held: true },
		{ age: "lapsed for an hour", ageMs: HOUR_MS, held: true },
		{ age: "lapsed for 25 hours", ageMs: 25 * HOUR_MS, held: false },
	]) {
		it(`${held ? "keeps the session, and writes it" : "refuses the session"}, when the row it left is ${age}`, async () => {
			await using db = await openLeaseDb("postgres", url ?? "");
			const storage = await db.open({ lease: LEASE });
			const { file, unlock } = await ownRowLeftLocked(db, storage, ageMs);
			let again: (() => void) | null | undefined;
			let waitedMs = Number.NaN;
			try {
				const started = performance.now();
				again = await storage.acquireSessionClaim?.(ID, file);
				waitedMs = performance.now() - started;
			} finally {
				await unlock();
			}
			expect({ held: typeof again === "function", afterItsBound: waitedMs >= 4500 }).toEqual({
				held,
				afterItsBound: true,
			});
			if (!held) return;
			expect(storage.sessionClaimLost?.(ID)).toBe(false);
			await storage.writeText(file, transcript(ID, "written under the claim"));
			await storage.drain();
			expect((await db.row(file))?.content).toBe(transcript(ID, "written under the claim"));
			again?.();
		}, 60_000);
	}

	// If this regresses, the older write commits last and erases what the store already told the session it had saved.
	for (const admittedFirst of [true, false]) {
		const when = admittedFirst ? "before the claim" : "after the claim gave up on the row";
		it(`writes nothing while an older write without a claim, admitted ${when}, is open, and then replaces what it stored`, async () => {
			await using db = await openLeaseDb("postgres", url ?? "");
			// The claim waits 5 s. The heartbeat at 8 s would renew a claim held by then, after the older write's admission.
			const storage = await db.open({ lease: { expiryMs: 60_000, heartbeatMs: 4000 } });
			const { file, unlock } = await ownRowLeftLocked(db, storage, HOUR_MS);
			const { older, gate } = await openOlderWriter(db);
			let olderWrite: Promise<unknown> = Promise.resolve();
			const admitOlderWrite = async (): Promise<void> => {
				gate.close();
				olderWrite = settled(older.writeText(file, transcript(ID, "older write without a claim")));
				await gate.paused();
			};
			let release: (() => void) | null | undefined;
			let newerWrite: unknown;
			let storedMeanwhile: string | undefined;
			try {
				try {
					if (admittedFirst) {
						await unlock();
						await admitOlderWrite();
					}
					release = await storage.acquireSessionClaim?.(ID, file);
				} finally {
					if (!admittedFirst) await unlock();
				}
				if (!admittedFirst) await admitOlderWrite();
				newerWrite = await settled(storage.writeText(file, transcript(ID, "newer write under the claim")));
				storedMeanwhile = (await db.row(file))?.content;
			} finally {
				gate.open();
				await olderWrite;
			}
			expect({
				kept: typeof release === "function",
				refusedForNow: isSessionStoreOutage(newerWrite),
				lost: storage.sessionClaimLost?.(ID),
				storedMeanwhile,
			}).toEqual({
				kept: true,
				refusedForNow: true,
				lost: false,
				storedMeanwhile: transcript(ID, "original user turn"),
			});
			await storage.writeText(file, transcript(ID, "newer write under the claim"));
			expect({ olderWrite: await olderWrite, stored: (await db.row(file))?.content }).toEqual({
				olderWrite: "done",
				stored: transcript(ID, "newer write under the claim"),
			});
			release?.();
		}, 60_000);
	}

	// If this regresses, a late heartbeat makes the row fresh while the older write is open, and the older write then
	// erases the session's entry.
	it("writes nothing of its session while an older write without a claim is open, though a late heartbeat reached its row, which it leaves lapsed, and stores the entry once after it", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		let heartbeat: GatedClient | undefined;
		const beats = countBeats(db);
		const storage = await db.open({
			lease: LEASE,
			wrap: client => {
				// Stopped before its one simple query, the heartbeat reaches the server only once the gate opens.
				heartbeat = gatedClient(
					client,
					new RegExp(`UPDATE (?:"[^"]+"\\.)?${db.leaseTable} SET heartbeat_at = `),
					"before",
				);
				return beats.wrap(heartbeat.client);
			},
		});
		if (!heartbeat) throw new Error("the claiming store's client was not gated");
		const { older, gate } = await openOlderWriter(db);
		const ownRow = async (): Promise<Array<{ holder: string; fresh: boolean }>> =>
			(await db.leases(ID)).map(({ holder, ageMs }) => ({ holder, fresh: ageMs < LEASE.expiryMs }));
		let olderWrite: Promise<unknown> = Promise.resolve();
		try {
			heartbeat.close();
			const { file, unlock } = await ownRowLeftLocked(db, storage, HOUR_MS, heartbeat.paused);
			await unlock();
			const left = await ownRow();
			expect(left).toEqual([{ holder: expect.any(String), fresh: false }]);
			gate.close();
			olderWrite = settled(older.writeText(file, transcript(ID, "older write without a claim")));
			await gate.paused();
			const answered = beats.answered();
			heartbeat.open();
			await until(() => beats.answered() > answered, 10_000, { what: "the late heartbeat to be answered" });
			expect(await ownRow()).toEqual(left);

			const { manager, notices } = await opened(storage, file);
			const retry = retryStarted(storage);
			manager.appendMessage(userTurn(TEXT));
			// The entry's claim gives up after 5 s. An entry that no lock refuses is stored before the 8 s end.
			await Promise.race([retry, Bun.sleep(8000)]);
			expect({
				stored: (await db.row(file))?.content,
				row: await ownRow(),
				lost: storage.sessionClaimLost?.(ID),
			}).toEqual({
				stored: transcript(ID, "original user turn"),
				row: left,
				lost: false,
			});

			gate.open();
			expect(await olderWrite).toBe("done");
			// The older write changed the entry both copies hold (`m1`), which this session left as it loaded it: its
			// whole rewrite keeps the older writer's value of that entry and adds its own entry once.
			expect({
				flushed: await settled(manager.flush()),
				stored: await occurrences(db, file, TEXT),
				older: await occurrences(db, file, "older write without a claim"),
				id: manager.getSessionId(),
				paths: await db.paths(),
				notices,
				lost: storage.sessionClaimLost?.(ID),
			}).toEqual({ flushed: "done", stored: 1, older: 1, id: ID, paths: [file], notices: [], lost: false });
			await manager.close();
		} finally {
			heartbeat.open();
			gate.open();
			await olderWrite;
		}
	}, 60_000);

	it("counts as unanswered, never as lost, when the row cannot be read, and claims at the next write", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		let unreadable = false;
		let failedReads = 0;
		const storage = await db.open({
			lease: LEASE,
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					unsafe(query, values) {
						if (!unreadable || !query.startsWith("SELECT host, pid, CASE "))
							return connection.unsafe(query, values);
						failedReads++;
						return Promise.reject(new Error("the lease row could not be read"));
					},
				})),
			}),
		});
		const { file, unlock } = await ownRowLeftLocked(db, storage, 0);
		let again: (() => void) | null | undefined;
		try {
			unreadable = true;
			again = await storage.acquireSessionClaim?.(ID, file);
		} finally {
			unreadable = false;
			await unlock();
		}
		expect({
			read: failedReads > 0,
			refused: again === null,
			lost: storage.sessionClaimLost?.(ID),
		}).toEqual({ read: true, refused: false, lost: false });
		await storage.writeText(file, transcript(ID, "written under the claim"));
		await storage.drain();
		expect((await db.row(file))?.content).toBe(transcript(ID, "written under the claim"));
		again?.();
	}, 60_000);

	it("keeps the id of a session opened over its own row, and moves nothing", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const storage = await db.open({ lease: LEASE });
		const { file, unlock } = await ownRowLeftLocked(db, storage, 0);
		const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
		const notices: SessionPersistenceNotice[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice));
		try {
			await manager.claimOpenedSession({});
		} finally {
			await unlock();
		}
		manager.appendMessage(userTurn("after the claim"));
		await manager.flush();
		expect({
			id: manager.getSessionId(),
			notices,
			paths: await db.paths(),
			stored: await occurrences(db, file, "after the claim"),
		}).toEqual({ id: ID, notices: [], paths: [file], stored: 1 });
		await manager.close();
	}, 60_000);

	it("stores an entry whose claim that lock refused once the lock has gone, with no other call and no reported failure", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const storage = await db.open({ lease: LEASE });
		const { file, unlock } = await ownRowLeftLocked(db, storage, 0);
		const { manager, errors, notices } = await opened(storage, file);
		const retry = retryStarted(storage);
		try {
			manager.appendMessage(userTurn(TEXT));
			// The entry's claim gives up after 5 s. Without a retry the entry is missing below, and nothing hangs here.
			await Promise.race([retry, Bun.sleep(8000)]);
		} finally {
			await unlock();
		}
		await until(async () => (await occurrences(db, file, TEXT)) > 0, 15_000).catch(() => undefined);
		expect({
			stored: await occurrences(db, file, TEXT),
			errors,
			failure: manager.getPersistenceFailure(),
			id: manager.getSessionId(),
			notices,
		}).toEqual({ stored: 1, errors: [], failure: undefined, id: ID, notices: [] });
		await manager.close();
	}, 60_000);

	// If this regresses, each new claim waits 5 s of its own for the lock, and the retry ends that much later; or the next
	// entry's send keeps the ended retry's end, has no wait left, and is refused while the lock is still held.
	it("reports an entry whose claim that lock keeps out one lease expiry after its write, keeps the id, and stores it with the next entry", async () => {
		await using db = await openLeaseDb("postgres", url ?? "");
		const lease = { expiryMs: 7000, heartbeatMs: 3000 };
		const storage = await db.open({ lease });
		const { file, unlock: unlockRow } = await ownRowLeftLocked(db, storage, 0);
		let unlocked = false;
		const unlock = async (): Promise<void> => {
			if (unlocked) return;
			unlocked = true;
			await unlockRow();
		};
		const { manager, errors, notices } = await opened(storage, file);
		let flushed: unknown;
		let waitedMs = Number.NaN;
		try {
			const startedAt = performance.now();
			manager.appendMessage(userTurn(TEXT));
			flushed = await settled(manager.flush());
			waitedMs = performance.now() - startedAt;
			// The last send's claim statement waits for the lock no later than that send's end, where the send stops
			// waiting for it: refused by the statement's lock timeout when its answer comes first, else as a claim still
			// being made.
			const stillBeingMade = flushed instanceof Error && /was still being made/.test(flushed.message);
			if (!stillBeingMade) expect(flushed).toMatchObject(LOCK_TIMEOUT);
			expect({
				afterOneExpiry: waitedMs >= lease.expiryMs,
				withinOneLeaseCheckOfIt: waitedMs < lease.expiryMs + 2500,
				reported: errors.length,
				id: manager.getSessionId(),
				notices,
			}).toEqual({ afterOneExpiry: true, withinOneLeaseCheckOfIt: true, reported: 1, id: ID, notices: [] });

			// The next entry comes at once, while the lock is still held: it starts a fresh attempt, with a lease wait of
			// its own, not the ended retry's, and its claim statement takes the row once the lock ends.
			manager.appendMessage(userTurn("after the lock"));
			const unlocking = Bun.sleep(1_000).then(unlock);
			await manager.flush();
			await unlocking;
		} finally {
			await unlock();
		}
		expect({
			stored: [await occurrences(db, file, TEXT), await occurrences(db, file, "after the lock")],
			failure: manager.getPersistenceFailure(),
		}).toEqual({ stored: [1, 1], failure: undefined });
		await manager.close();
	}, 60_000);
});
