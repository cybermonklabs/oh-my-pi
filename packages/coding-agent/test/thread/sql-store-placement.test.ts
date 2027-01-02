/**
 * Where main places a subagent run, by the session store it runs on (E9 639ab076's loss 2).
 *
 * `runSubprocessPlaced` (a fresh spawn) and `revivePersistedPlaced` (a cold revival) hand a run to the worker pool,
 * which puts it on a worker thread or keeps it on main by its own load rule. A store that cannot cross the worker
 * boundary (a module store, any store an SDK caller built) keeps the run on main before the pool is asked. The SQL
 * store the CLI opens (`OMP_SESSION_STORAGE=sql` on PostgreSQL or MySQL, resolved here as main resolves it) must not:
 * kept on main, every SQL subagent shares main's event loop, and a busy main loop holds their store transactions
 * open (the 25P03 terminations) and delays their writes and messages.
 *
 * Each row asks with a pool that records whether it was asked and answers "main", so the run itself is the
 * scripted `runHere`/`reviveHere`; the reading is whether the pool was asked at all.
 * Controls: the file store is handed to the pool, and a store built in-process stays on main without asking it.
 *
 * A worker runs a run that names no store of its own on its default store, which is a client of the storage thread
 * once main's store runs there. A run that names the file store while that thread runs (review fix 7) stays on main,
 * else it would write the SQL store; the same row's control: a run that names no store still goes to the pool.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { FileSessionStorage, MemorySessionStorage, type SessionStorage } from "../../src/session/session-storage";
import { resolveSessionStorage } from "../../src/session/session-storage-config";
import { storageThreadHost } from "../../src/session/storage-thread-host";
import type { ExecutorOptions } from "../../src/task/executor";
import type { PersistedReviveSpec } from "../../src/task/persisted-revive";
import type { SingleResult } from "../../src/task/task-details";
import { revivePersistedPlaced, runSubprocessPlaced } from "../../src/thread/executor-routing";
import type { SubagentWorkerPool } from "../../src/thread/subagent-worker";

const BACKENDS = [
	{ name: "PostgreSQL", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ name: "MySQL", url: process.env.OMP_TEST_SQL_MYSQL_URL },
] as const;

const temps: TempDir[] = [];
const opened: SessionStorage[] = [];

afterAll(async () => {
	for (const storage of opened) await storage.releaseHeldClaims?.().catch(() => undefined);
	// The store the CLI opens runs on the session storage thread (when the switch is on): end it with the file.
	await storageThreadHost()
		?.shutdown()
		.catch(() => undefined);
	for (const dir of temps) dir.removeSync();
});

/** The store main opens for `OMP_SESSION_STORAGE=sql` with a connection-string file naming `url`. */
async function cliSqlStore(url: string): Promise<SessionStorage> {
	const dir = TempDir.createSync("@omp-sql-placement-");
	temps.push(dir);
	const dsnFile = path.join(dir.path(), "dsn");
	await Bun.write(dsnFile, url);
	const storage = await resolveSessionStorage({
		settings: Settings.isolated(),
		env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
	});
	opened.push(storage);
	return storage;
}

/** A pool that records each ask and keeps the run on main. */
function recordingPool(): { pool: SubagentWorkerPool; asked: string[] } {
	const asked: string[] = [];
	const onMain = { worker: undefined, release() {} };
	const pool = {
		place() {
			asked.push("place");
			return onMain;
		},
		async settle() {
			return onMain;
		},
		async acquire() {
			asked.push("acquire");
			return onMain;
		},
	} as unknown as SubagentWorkerPool;
	return { pool, asked };
}

const result = { exitCode: 0 } as unknown as SingleResult;

/** Where a fresh spawn and a cold revival on `storage` went: whether the pool was asked, and the runs main ran. */
async function placementOf(
	storage: SessionStorage | undefined,
): Promise<{ asked: string[]; ranHere: number; revivedHere: number }> {
	const { pool, asked } = recordingPool();
	let ranHere = 0;
	let revivedHere = 0;
	await runSubprocessPlaced(pool, { sessionStorage: storage } as unknown as ExecutorOptions, async () => {
		ranHere++;
		return result;
	});
	await revivePersistedPlaced(
		pool,
		{ sessionStorage: storage } as unknown as PersistedReviveSpec,
		{ id: "placement-probe" } as never,
		async () => {
			revivedHere++;
			return {} as never;
		},
	);
	return { asked, ranHere, revivedHere };
}

describe("subagent placement by session store", () => {
	it("control: a run on the file store is handed to the pool, as a fresh spawn and as a cold revival", async () => {
		expect(await placementOf(new FileSessionStorage())).toEqual({
			asked: ["place", "acquire"],
			ranHere: 1,
			revivedHere: 1,
		});
	});

	it("control: a store built in this thread (a module or SDK store) keeps the run on main without asking the pool", async () => {
		expect(await placementOf(new MemorySessionStorage())).toEqual({ asked: [], ranHere: 1, revivedHere: 1 });
	});

	for (const backend of BACKENDS) {
		it.skipIf(!backend.url)(
			`a run on the SQL store the CLI opens on ${backend.name} is handed to the pool, as a fresh spawn and as a cold revival`,
			async () => {
				const storage = await cliSqlStore(backend.url ?? "");
				expect(await placementOf(storage)).toEqual({
					asked: ["place", "acquire"],
					ranHere: 1,
					revivedHere: 1,
				});
			},
		);

		it.skipIf(!backend.url)(
			`a run that names the file store stays on main while the SQL store the CLI opens on ${backend.name} runs on the storage thread`,
			async () => {
				const storage = await cliSqlStore(backend.url ?? "");
				expect<SessionStorage | undefined>(storageThreadHost()?.main).toBe(storage);
				expect({
					namesNoStore: await placementOf(undefined),
					namesFileStore: await placementOf(new FileSessionStorage()),
				}).toEqual({
					namesNoStore: { asked: ["place", "acquire"], ranHere: 1, revivedHere: 1 },
					namesFileStore: { asked: [], ranHere: 1, revivedHere: 1 },
				});
			},
		);
	}
});
