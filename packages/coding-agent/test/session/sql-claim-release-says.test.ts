/**
 * The waits of a SQL store's own drain, after the shared drain has returned, and the bound of the release of the
 * claims it holds: each says itself, as the shared drain does, and says nothing once it has ended.
 *
 * The case this file is for: a close of the session that owns a claim, while a subagent's transcript write under that
 * claim is held. The shared drain of the session's own file finds that file quiet and stops saying anything; the SQL
 * drain then waits for the release of the claim, which waits for the subagent's write. That close stayed pending
 * with no line at all, so the manager never reached the scan of the sessions it closed.
 *
 * Runs on SQLite always, and on PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a
 * database. The interval is set in process ({@link setSessionWaitSaysAfterMs}): the test preload strips every `OMP_`
 * variable that is not `OMP_TEST_`.
 *
 * Real time, not fake timers: the store talks to a database, which no fake clock reaches, and the line under test is
 * the store's own interval timer. A cell waits for a line by polling for it; the only fixed waits are those that show
 * a line is NOT said, which no event can signal.
 */
import { describe, expect, it, type Mock, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { SessionManager, setSessionWaitSaysAfterMs } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type GatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	STILL,
	transcript,
} from "./sql-session-lease-fixture";

/** Long enough that a close with nothing to wait for (one lease delete on a local server) ends inside it. */
const SAY_MS = 200;
/** How long a cell looks for a line it expects: many intervals, so one missed tick cannot fail it. */
const LOOK_MS = 5_000;
const OWNER = "01a2f000-0000-7000-8000-0000000000c1";
const WORKER = "01a2f000-0000-7000-8000-0000000000c2";
const STORE_WAIT = "A session is still waiting for the session store";
const GAVE_UP = "SqlSessionStorage stopped waiting to give back the claims it holds";

type Line = Record<string, unknown>;
type Warn = Mock<typeof logger.warn>;

/** The store's wait lines `warn` has seen, as their context objects. */
function storeLines(warn: Warn): Line[] {
	return warn.mock.calls.filter(([message]) => message === STORE_WAIT).map(([, context]) => context as Line);
}

/** The first wait line `match` takes, looked for with real sleeps (the line is on a timer), or `undefined`. */
async function lineWithin(warn: Warn, match: (line: Line) => boolean, ms = LOOK_MS): Promise<Line | undefined> {
	const end = Date.now() + ms;
	for (;;) {
		const line = storeLines(warn).find(match);
		if (line || Date.now() >= end) return line;
		await Bun.sleep(10);
	}
}

/**
 * `client`, whose statement `holds` takes waits right before it runs until the test opens the gate: in a transaction,
 * on a reserved connection, and through the client's own `unsafe`, where the SQLite store runs its `BEGIN IMMEDIATE`
 * transactions (the fixture's `gatedClient` holds the first two only, so on SQLite it never holds anything).
 */
function holdingClient(
	client: SqlSessionStorageClient,
	holds: (query: string, values: readonly unknown[] | undefined) => boolean,
): GatedClient {
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	const hold = async (query: string, values: readonly unknown[] | undefined): Promise<void> => {
		if (!gate || !holds(query, values)) return;
		reached.resolve();
		await gate.promise;
	};
	const held = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await hold(query, values);
			return executor.unsafe(query, values);
		},
	});
	return {
		client: {
			options: client.options,
			unsafe: held(client).unsafe,
			transaction: callback => client.transaction(transaction => callback(held(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, held),
		},
		close() {
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
		},
		paused: () => reached.promise,
		open() {
			gate?.resolve();
			gate = undefined;
		},
	};
}

/**
 * Every wait `store` arms through its sayer: those armed now (`active`) and every one armed since (`armed`). With it a
 * cell sees which sayer is running when a line is said, so it can tell a second line for one wait from a first.
 */
function recordSayers(store: SqlSessionStorage) {
	const active = new Map<number, string>();
	const armed: string[] = [];
	let next = 0;
	const original = store._sayWhileWaiting;
	store._sayWhileWaiting = function (wait, file, sessions) {
		const id = next++;
		active.set(id, wait);
		armed.push(wait);
		const stop = original.call(this, wait, file, sessions);
		return () => {
			active.delete(id);
			stop();
		};
	};
	return { active: () => [...active.values()], armed };
}

/**
 * A manager on a stored session that claims it, and the transcript of a subagent of that session (under its
 * artifacts directory, so the session's claim fences it by its key), with a gate on that transcript's writes.
 */
async function openedSession(db: LeaseDb) {
	const sessions = path.join(db.dir.path(), "sessions");
	const file = path.join(sessions, `2026-12-29T00-00-00-000Z_${OWNER}.jsonl`);
	const worker = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
	let workerGate: GatedClient | undefined;
	const store = await db.open({
		lease: STILL,
		wrap: client => {
			workerGate = holdingClient(client, (_query, values) => values?.includes(worker) === true);
			return workerGate.client;
		},
	});
	if (!workerGate) throw new Error("the store's client was not gated");
	const manager = await SessionManager.open(file, sessions, store, {
		initialCwd: "/project",
		suppressBreadcrumb: true,
	});
	manager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const queueWorker = () => store.writeTextSync(worker, transcript(WORKER, "the subagent's last line"));
	return { store, manager, file, worker, workerGate, queueWorker };
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`a SQL store's own drain says its waits (${adapter})`, () => {
		it("a close whose claim release waits for a subagent's held write says so, with the path, and stops after", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { store, manager, file, worker, workerGate, queueWorker } = await openedSession(db);
			const sayers = recordSayers(store);
			const releaseWait = `the claim release of ${file}`;
			workerGate.close();
			queueWorker();
			await workerGate.paused();
			setSessionWaitSaysAfterMs(SAY_MS);
			const warn = vi.spyOn(logger, "warn");
			let closed = false;
			const close = manager.close().then(() => {
				closed = true;
			});
			try {
				const line = await lineWithin(warn, said => said.wait === releaseWait);
				// Without its own sayer this close waits here with no line: every wait line it has said is listed.
				expect({ line: line !== undefined, said: storeLines(warn).map(said => said.wait) }).toEqual({
					line: true,
					said: expect.arrayContaining([releaseWait]),
				});
				expect(line?.path).toBe(file);
				expect(line?.pendingPaths).toContain(worker);
				expect(closed).toBe(false);
				// One line for this wait: the shared drain's sayer for the same file stopped before this one was
				// armed, and the scan has not begun, so this is the only sayer running while the close waits here.
				expect(sayers.active()).toEqual([releaseWait]);
				expect(storeLines(warn).filter(said => said.wait === `the drain of ${file}`)).toEqual([]);
				workerGate.open();
				await close;
				// The wait has ended, so it is said no more.
				const saidOnce = storeLines(warn).filter(said => said.wait === releaseWait).length;
				await Bun.sleep(SAY_MS * 4);
				expect(storeLines(warn).filter(said => said.wait === releaseWait).length).toBe(saidOnce);
			} finally {
				workerGate.open();
				await close;
				setSessionWaitSaysAfterMs(undefined);
				warn.mockRestore();
			}
			expect((await db.row(worker))?.content).toContain("the subagent's last line");
		}, 60_000);

		it("a close with nothing held arms the same sayer and says nothing", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { store, manager, file } = await openedSession(db);
			const sayers = recordSayers(store);
			setSessionWaitSaysAfterMs(SAY_MS);
			const warn = vi.spyOn(logger, "warn");
			try {
				await manager.close();
				await Bun.sleep(SAY_MS * 2);
				// The control is the same instrument: the sayer was armed for this close's claim release, and it ended
				// before its interval did.
				expect(sayers.armed).toContain(`the claim release of ${file}`);
				expect(sayers.active()).toEqual([]);
				expect(storeLines(warn)).toEqual([]);
			} finally {
				setSessionWaitSaysAfterMs(undefined);
				warn.mockRestore();
			}
		}, 60_000);

		it("a drain of the whole store waiting for a blob land says so", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			let blobGate: GatedClient | undefined;
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					blobGate = holdingClient(client, query =>
						new RegExp(`^INSERT INTO \\S*${db.table}_blobs\\b`).test(query),
					);
					return blobGate.client;
				},
			});
			if (!blobGate) throw new Error("the store's client was not gated");
			const sayers = recordSayers(store);
			const data = Buffer.from("the bytes of an image no table holds yet");
			blobGate.close();
			store.blobTier.store(crypto.createHash("sha256").update(data).digest("hex"), data, "image/png");
			await blobGate.paused();
			setSessionWaitSaysAfterMs(SAY_MS);
			const warn = vi.spyOn(logger, "warn");
			let drained = false;
			const draining = store.drain().then(() => {
				drained = true;
			});
			try {
				const line = await lineWithin(warn, said => said.wait === "the blob land of the whole store");
				expect({ line: line !== undefined, said: storeLines(warn).map(said => said.wait) }).toEqual({
					line: true,
					said: expect.arrayContaining(["the blob land of the whole store"]),
				});
				expect(drained).toBe(false);
				expect(sayers.active()).toEqual(["the blob land of the whole store"]);
			} finally {
				blobGate.open();
				await draining;
				setSessionWaitSaysAfterMs(undefined);
				warn.mockRestore();
			}
		}, 60_000);

		it("gives the claims it holds back within their bound, and says what it stopped waiting for", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { store, manager, worker, workerGate, queueWorker } = await openedSession(db);
			workerGate.close();
			queueWorker();
			await workerGate.paused();
			const warn = vi.spyOn(logger, "warn");
			try {
				const started = performance.now();
				await store.releaseHeldClaims?.();
				// The release's bound (2 s for the delete, 250 ms of grace) and a margin for a busy machine.
				expect(performance.now() - started).toBeLessThan(4_000);
				const gaveUp = warn.mock.calls
					.filter(([message]) => message.startsWith(GAVE_UP))
					.map(([, context]) => context);
				// Without the line, a process that exits now loses the held write and nothing says so.
				expect(gaveUp).toEqual([
					expect.objectContaining({
						sessions: [OWNER],
						pendingPaths: expect.arrayContaining([worker]),
					}),
				]);
			} finally {
				workerGate.open();
				warn.mockRestore();
			}
			await manager.close();
			expect((await db.row(worker))?.content).toContain("the subagent's last line");
		}, 60_000);
	});
}
