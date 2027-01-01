/**
 * Members of `SessionStorage` that a SQL store has and that its storage thread's client must offer, each with the
 * arguments the store takes. Release 3 gave the store `findTitles` (e6e6b47c: archive.search asks the store for
 * titles) and `refreshChanged` (e6e6b47c, a58de4d7: a listing of every project reads only the hours that changed),
 * a 64 KiB first page for the line pass (5b622852: `SCAN_LINES_READ_BYTES`), and a session id for
 * `isSessionOwnedElsewhere` (5b622852). Release 4 gave it `drainQueued` (46c3bbb4): a flush waits for the writes
 * queued when it began, not for every write a running session goes on making. A caller tests for an optional member
 * and takes its fallback where the store lacks it, so a client that lacks one loses the change in silence.
 *
 * Each row goes through a client of the thread built as `StorageThreadHost` builds main's. The `findTitles` row uses
 * `StorageThreadHost.main` itself. The others need instruments inside the thread, so they run the real thread entry
 * behind `./fixtures/storage-thread-spy-entry.ts`, which counts the bytes the store's statements return, the store's
 * refreshes and its `drainQueued` calls, records what its `isSessionOwnedElsewhere` is asked, and on command refuses
 * a drain. Each row has a control: the same read on a store of this process on the same database, or, for the
 * session id, the instrument's record of the call's path, or, for the refusal of a `drainQueued`, that of a `drain`.
 *
 * PostgreSQL and MySQL/MariaDB, when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a server.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { listStatedSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { StorageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { byteSize, Longest, recordClient } from "../helpers/longest-value";
import { type FaultThread, startFaultThread } from "./fixtures/storage-thread-fault-host";
import type { StorageThreadSpyReport } from "./fixtures/storage-thread-spy-entry";
import { cliDatabase, ROW_LEASE_BACKENDS, transcript } from "./sql-session-lease-fixture";

const SPY_ENTRY = new URL("./fixtures/storage-thread-spy-entry.ts", import.meta.url);
const TITLE = "zebra crossing rework";
/** What a line pass that stops at its first line may fetch: a 64 KiB first page and the parts that start in it. */
const LINE_PASS_BOUND = 256 * 1024;

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A throwaway database on the server `url` names. */
async function database(adapter: (typeof ROW_LEASE_BACKENDS)[number]["adapter"], url: string) {
	const db = await cliDatabase(adapter, url);
	cleanups.push(() => db[Symbol.asyncDispose]());
	return db;
}

/** `recordClient`'s `after`: while `fetched.on`, add the bytes of the values each statement returns. */
function countReturned(fetched: { bytes: number; on: boolean }) {
	return (_query: string, rows: unknown): void => {
		if (!fetched.on) return;
		for (const row of rows as unknown[]) {
			if (row && typeof row === "object") for (const value of Object.values(row)) fetched.bytes += byteSize(value);
		}
	};
}

/** A SQL store of this process on `dsn`, every row loaded; with `fetched`, it counts the bytes its reads return. */
async function ownStore(dsn: string, fetched?: { bytes: number; on: boolean }): Promise<SqlSessionStorage> {
	const sql = new SQL(dsn, { max: 2 });
	const client = fetched ? recordClient(sql, new Longest(), undefined, countReturned(fetched)) : sql;
	const store = await SqlSessionStorage.create({ client, claims: false, createTable: false });
	cleanups.push(async () => {
		await store.drain().catch(() => undefined);
		await sql.end().catch(() => undefined);
	});
	await store.refresh();
	return store;
}

/** The thread over `dsn` behind the spy entry, and a client of it made as `StorageThreadHost` makes main's. */
async function spiedThread(dsn: string): Promise<{ thread: FaultThread; client: RemoteSessionStorage }> {
	const thread = await startFaultThread(dsn, { entry: SPY_ENTRY });
	cleanups.push(() => thread.terminate());
	const { ends } = thread.clientEnds("main");
	const client = new RemoteSessionStorage(ends, thread.capabilities, {
		onSyncFailure: err => err,
		unreferenced: true,
	});
	return { thread, client };
}

/** What the spy entry saw while `run` ran. */
async function spied(thread: FaultThread, run: () => Promise<unknown>): Promise<StorageThreadSpyReport> {
	await thread.fault("spy-start");
	await run();
	await thread.fault("spy-stop");
	const said = thread.heldLog.findLast(what => what.startsWith("spy "));
	if (!said) throw new Error("the spy entry said nothing");
	return JSON.parse(said.slice("spy ".length)) as StorageThreadSpyReport;
}

/** One transcript line holding `entry`. */
function jsonLine(entry: object): string {
	return `${JSON.stringify(entry)}\n`;
}

/**
 * A transcript whose line pass stops at its first line, built as `restart-reads-once.test.ts` builds one: a header
 * and a 38 KB record written whole, then a prompt and six 150 KB replies appended one at a time, each a part of its
 * own.
 */
async function writeLongTranscript(store: SessionStorage, key: string): Promise<void> {
	const header = { type: "session", version: 3, id: "r6-members", timestamp: "2027-01-01T00:00Z", cwd: "/work" };
	const committed = {
		type: "custom",
		customType: "committed-head",
		id: "c1",
		parentId: null,
		data: { systemPrompt: "s".repeat(38_000) },
	};
	const prompt = { role: "user", content: "first prompt" };
	const rest = [jsonLine({ type: "message", id: "m1", parentId: "c1", message: prompt })];
	for (let n = 2; n < 8; n++) {
		const reply = { role: "assistant", content: [{ type: "text", text: `${n} ${"r".repeat(150_000)}` }] };
		rest.push(jsonLine({ type: "message", id: `m${n}`, parentId: `m${n - 1}`, message: reply }));
	}
	await store.writeText(key, jsonLine(header) + jsonLine(committed));
	const writer = store.openWriter(key);
	for (const line of rest) {
		await writer.append(line);
		await store.drain(key);
	}
	await writer.close();
	await store.drain();
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`the storage thread's client offers the SQL store's members, on ${adapter}`, () => {
		/**
		 * A storage thread on the row's database with main's client, and a session whose row holds {@link TITLE}: written
		 * by a store of this process, its title set as release 3's own test of `findTitles` sets one
		 * (`sql-session-keyed-listing.test.ts`).
		 */
		async function titledSession(): Promise<{ host: StorageThreadHost; own: SqlSessionStorage; file: string }> {
			const db = await database(adapter, url ?? "");
			const host = await StorageThreadHost.start({
				dsn: db.dsn,
				poolMax: 2,
				idleTimeoutSeconds: 20,
				createTable: true,
				openOnFirstUse: false,
				source: "OMP_SESSION_SQL_DSN_FILE",
				dsnFile: "the row's own database",
			});
			cleanups.push(() => host.shutdown());
			await host.main.refresh?.();
			const own = await ownStore(db.dsn);
			const file = "/r6/sessions/--work--/titled.jsonl";
			await own.writeText(file, transcript("r6-members-titled", "paint the zebra crossing"));
			await own.drain();
			await db.sql`UPDATE omp_session_files SET title = ${TITLE} WHERE path = ${file}`;
			return { host, own, file };
		}

		it("findTitles through main's client answers the titles the store holds", async () => {
			const { host, file } = await titledSession();
			expect(await host.main.findTitles?.(["zebra"])).toEqual([{ path: file, title: TITLE }]);
		}, 90_000);

		it("findTitles on a store of this process answers them (control)", async () => {
			const { own, file } = await titledSession();
			expect(await own.findTitles(["zebra"])).toEqual([{ path: file, title: TITLE }]);
		}, 90_000);

		/** Two sessions in two projects under `root`, written by a store of this process. */
		async function twoProjects(dsn: string, root: string): Promise<void> {
			const writer = await ownStore(dsn);
			await writer.writeText(`${root}/--a--/a.jsonl`, transcript("r6-members-a", "first"));
			await writer.writeText(`${root}/--b--/b.jsonl`, transcript("r6-members-b", "second"));
			await writer.drain();
		}

		/** How many sessions the listing of every project under `root` finds through `storage` as the default store. */
		async function listEveryProject(storage: SessionStorage, root: string): Promise<number> {
			const previous = defaultSessionStorage();
			setDefaultSessionStorage(storage);
			try {
				return (await listStatedSessionFiles({ sessionsRoot: root })).length;
			} finally {
				setDefaultSessionStorage(previous);
			}
		}

		it("a listing of every project through the client runs refreshChanged on the thread's store, not a whole refresh", async () => {
			const db = await database(adapter, url ?? "");
			const { thread, client } = await spiedThread(db.dsn);
			await twoProjects(db.dsn, "/r6/sessions");
			let listed = 0;
			const report = await spied(thread, async () => {
				listed = await listEveryProject(client, "/r6/sessions");
			});
			expect({ listed, refreshChanged: report.refreshChanged, refreshWhole: report.refreshWhole }).toEqual({
				listed: 2,
				refreshChanged: 1,
				refreshWhole: 0,
			});
		}, 90_000);

		it("a listing of every project on a store of this process runs refreshChanged, not a whole refresh (control)", async () => {
			const db = await database(adapter, url ?? "");
			await spiedThread(db.dsn);
			await twoProjects(db.dsn, "/r6/sessions");
			const own = await ownStore(db.dsn);
			const changed = spyOn(own, "refreshChanged");
			const refresh = spyOn(own, "refresh");
			const listed = await listEveryProject(own, "/r6/sessions");
			const refreshWhole = refresh.mock.calls.filter(args => args[0] === undefined).length;
			expect({ listed, refreshChanged: changed.mock.calls.length, refreshWhole }).toEqual({
				listed: 2,
				refreshChanged: 1,
				refreshWhole: 0,
			});
		}, 90_000);

		it("a line pass through the client that stops at its first line fetches what a 64 KiB first page holds", async () => {
			const db = await database(adapter, url ?? "");
			const { thread, client } = await spiedThread(db.dsn);
			const key = "/r6/sessions/--work--/long.jsonl";
			await writeLongTranscript(await ownStore(db.dsn), key);
			const lines: string[] = [];
			const visit = (line: string): boolean => {
				lines.push(line);
				return true;
			};
			const report = await spied(thread, () => client.scanLines!(key, visit));
			expect(lines.map(line => line.slice(0, 16))).toEqual(['{"type":"session']);
			expect(report.fetched).toBeLessThan(LINE_PASS_BOUND);
		}, 90_000);

		it("a line pass on a store of this process that stops at its first line fetches what its first page holds (control)", async () => {
			const db = await database(adapter, url ?? "");
			await spiedThread(db.dsn);
			const key = "/r6/sessions/--work--/long.jsonl";
			await writeLongTranscript(await ownStore(db.dsn), key);
			const fetched = { bytes: 0, on: false };
			const own = await ownStore(db.dsn, fetched);
			const lines: string[] = [];
			fetched.on = true;
			await own.scanLines(key, line => {
				lines.push(line);
				return true;
			});
			fetched.on = false;
			expect(lines.map(line => line.slice(0, 16))).toEqual(['{"type":"session']);
			expect(fetched.bytes).toBeLessThan(LINE_PASS_BOUND);
		}, 90_000);

		it("isSessionOwnedElsewhere through the client reaches the store with the session id", async () => {
			const db = await database(adapter, url ?? "");
			const { thread, client } = await spiedThread(db.dsn);
			const path = "/r6/sessions/--work--/owned.jsonl";
			const report = await spied(thread, async () => {
				expect(client.isSessionOwnedElsewhere?.(path, "r6-members-owned")).toBe(false);
			});
			expect(report.ownedElsewhere).toEqual([[path, "r6-members-owned"]]);
		}, 90_000);

		it("isSessionOwnedElsewhere through the client reaches the store's instrument with its path (control)", async () => {
			const db = await database(adapter, url ?? "");
			const { thread, client } = await spiedThread(db.dsn);
			const path = "/r6/sessions/--work--/owned.jsonl";
			const report = await spied(thread, async () => {
				expect(client.isSessionOwnedElsewhere?.(path)).toBe(false);
			});
			expect(report.ownedElsewhere.map(args => args[0])).toEqual([path]);
		}, 90_000);

		/** A manager's new session, written through `storage` and flushed once (a flush of a session that goes on). */
		async function flushOnce(storage: SessionStorage): Promise<void> {
			const dir = TempDir.createSync("@omp-storage-thread-members-");
			cleanups.push(() => dir.remove());
			const manager = SessionManager.create(dir.join("project"), dir.join("sessions"), storage);
			manager.appendMessage({ role: "user", content: "flush the queue", timestamp: Date.now() });
			await manager.flush();
			await manager.close();
		}

		it("a flush through the client drains the writes queued when it began: drainQueued on the thread's store", async () => {
			const db = await database(adapter, url ?? "");
			const { thread, client } = await spiedThread(db.dsn);
			const report = await spied(thread, () => flushOnce(client));
			expect(report.drainQueued).toBeGreaterThan(0);
		}, 90_000);

		it("a flush on a store of this process drains the writes queued when it began (control)", async () => {
			const db = await database(adapter, url ?? "");
			await spiedThread(db.dsn);
			const own = await ownStore(db.dsn);
			const queued = spyOn(own, "drainQueued");
			await flushOnce(own);
			expect(queued.mock.calls.length).toBeGreaterThan(0);
		}, 90_000);

		/** The path the refusal rows drain. The spy's store records the refusal under another path first. */
		const drained = "/r6/sessions/--work--/drained.jsonl";

		/** The path the client names for the refusal a `drain` or `drainQueued` of `drained` ended with. */
		async function refusedDrain(queued: boolean): Promise<unknown> {
			const db = await database(adapter, url ?? "");
			const { thread, client } = await spiedThread(db.dsn);
			await thread.fault(queued ? "refuse-drain-queued" : "refuse-drain");
			const refused = await (queued ? client.drainQueued!(drained) : client.drain(drained)).then(
				() => undefined,
				(err: unknown) => err,
			);
			return client.refusalPath?.(refused);
		}

		it("a refused drainQueued through the client names the drained path, of the two the store recorded the refusal under", async () => {
			expect(await refusedDrain(true)).toBe(drained);
		}, 90_000);

		it("a refused drain of a path through the client names the drained path, of the two the store recorded it under (control)", async () => {
			expect(await refusedDrain(false)).toBe(drained);
		}, 90_000);
	});
}
