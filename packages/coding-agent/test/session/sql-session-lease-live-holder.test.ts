/**
 * A waiting opener does not take over the lease of a holder it can prove alive on its own host (INFRA-3570).
 *
 * The field case: a root omp session held its lease while its main loop was blocked, so its heartbeat lapsed; a
 * subagent of that session ran `omp --resume <a subagent file inside the root's session directory> --print` from
 * bash, in the same pod. A subagent transcript is written under its root session's lease (`sessionLeaseId`), so that
 * resume claimed the ROOT's lease, waited for it, and took it over once the heartbeat was 30 s old; the live root then
 * found its claim lost and, under `OMP_SESSION_EXCLUSIVE=1`, exited 1.
 *
 * Each case runs the holder and the opener as two processes on this host, the opener through the CLI's own
 * `createSessionManager` on that same argument list. The holder's heartbeat stops through its store's client
 * (`gateBeats`: each beat fails before it reaches the server) while the process lives on, and the lease expires on the
 * database clock on its own. An opener takes the lease over only when it cannot prove the holder alive: another host,
 * a pid that does not run, or a running pid that is not the process that wrote the row (its start mark differs). Two
 * rows run two stores of THIS process instead: a lease row of this process's own pid counts as held only while a
 * store of it still holds that lease.
 * PostgreSQL and MySQL (or MariaDB) when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import {
	DB_NOW,
	type LeaseDb,
	LeaseProcess,
	type LeaseProcessConfig,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	transcript,
	until,
} from "./sql-session-lease-fixture";

// These cases wait in real time on purpose: the opener is the CLI's resume, whose wait for a held lease is the real
// `SESSION_OPEN_CLAIM_WAIT_MS` (35 s), and each lease expires on the database clock.

/** Short lease timings for both processes: the holder's lease is expired 3 s after its last beat. */
const BEAT = { expiryMs: 3000, heartbeatMs: 500 };
const ID = "01a2966d-0000-7000-8000-00000000c0de";

interface Case {
	db: LeaseDb;
	config: LeaseProcessConfig;
	dir: string;
	cwd: string;
	/** The root session's file. */
	file: string;
	/** Its artifacts directory, under which its subagent transcripts are written. */
	stem: string;
	/** A subagent transcript inside the root's session directory. */
	child: string;
	holder: LeaseProcess;
	/** The holder's token on the lease row, read once it holds the session. */
	token: string;
	[Symbol.asyncDispose](): Promise<void>;
}

/**
 * The root session {@link ID} with a subagent transcript under it, held by another process that has written a turn
 * and keeps its subagent's transcript open, as a root session running a subagent does.
 */
async function heldRoot(adapter: string, url: string): Promise<Case> {
	const db = await openLeaseDb(adapter as "postgres" | "mysql", url);
	const cwd = db.dir.path();
	const dir = db.dir.join("sessions");
	const file = path.join(dir, `2026-12-29T03-00-00-000Z_${ID}.jsonl`);
	const stem = file.slice(0, -".jsonl".length);
	const child = path.join(stem, "LeakScan", "LeakScan.Accept.jsonl");
	const seed = await db.open({ claims: false });
	await seed.writeText(file, transcript(ID, "before", cwd));
	await seed.writeText(child, transcript("Accept", "subagent before", cwd));
	await seed.drain();
	const config = { dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: BEAT };
	const holder = await LeaseProcess.start({ ...config, gateBeats: true }, db.dir.join("holder"));
	const held = await holder.run({ op: "hold", file, sessionDir: dir, subagent: child });
	expect([held.error, held.sessionFile]).toEqual([undefined, file]);
	const [row] = await db.leases(ID);
	expect([row?.host, row?.pid]).toEqual([os.hostname(), holder.pid]);
	return {
		db,
		config,
		dir,
		cwd,
		file,
		stem,
		child,
		holder,
		token: row?.holder ?? "",
		async [Symbol.asyncDispose]() {
			await holder[Symbol.asyncDispose]();
			await db[Symbol.asyncDispose]();
		},
	};
}

/** Stop the holder's heartbeat and wait until its lease is expired on the database clock. */
async function expire(held: Case): Promise<void> {
	expect((await held.holder.run({ op: "stopBeats" })).error).toBeUndefined();
	await until(async () => ((await held.db.leases(ID))[0]?.ageMs ?? 0) > BEAT.expiryMs + 250, 15_000, {
		what: "the holder's lease to expire",
	});
}

/** The field's command line: `omp --resume <subagent file of the root> --print` in a second process. */
async function resumeChild(held: Case) {
	const opener = await LeaseProcess.start(held.config, held.db.dir.join("opener"));
	const resumed = await opener.run({
		op: "resume",
		args: ["--session-dir", held.dir, "--resume-in-cwd", "--resume", held.child, "--print", "--wait-async", "go on"],
		cwd: held.cwd,
	});
	return { opener, resumed };
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a resume of a live root's subagent transcript on this host (${adapter})`, () => {
		it("does not take over a live holder whose heartbeat stopped: it waits, names the holder, and forks; the holder's next beat renews its lease", async () => {
			await using held = await heldRoot(adapter, url ?? "");
			await expire(held);
			const { opener, resumed } = await resumeChild(held);
			await using _opener = opener;
			expect(resumed.error).toBeUndefined();
			const [after] = await held.db.leases(ID);
			const resumedFile = resumed.sessionFile ?? "";
			expect({
				holderKept: after?.holder === held.token,
				holderPid: after?.pid,
				// The CLI's own wait notice names the holder it waited for, as it does for a fresh lease.
				waitedForHolder: resumed.stderr?.includes(`(host ${os.hostname()}, pid ${held.holder.pid})`),
				// Refused, the subagent transcript forks beside the root instead of writing in its directory.
				resumedUnderRoot: resumedFile === held.child || resumedFile.startsWith(`${held.stem}${path.sep}`),
				childUntouched: !((await held.db.row(held.child))?.content ?? "").includes(`resumed by ${opener.pid}`),
			}).toEqual({
				holderKept: true,
				holderPid: held.holder.pid,
				waitedForHolder: true,
				resumedUnderRoot: false,
				childUntouched: true,
			});

			// The holder's next heartbeat renews the row it still holds, and its writes land where they did.
			expect((await held.holder.run({ op: "startBeats" })).error).toBeUndefined();
			await until(
				async () => ((await held.db.leases(ID))[0]?.ageMs ?? Number.POSITIVE_INFINITY) < BEAT.expiryMs,
				10_000,
				{
					what: "the holder's heartbeat to renew its lease",
				},
			);
			expect((await held.db.leases(ID))[0]?.holder).toBe(held.token);
			const parent = await held.holder.run({ op: "append", text: "root's turn after the wait" });
			const subagent = await held.holder.run({ op: "appendSubagent", text: "subagent's turn after the wait" });
			expect([parent.error, parent.sessionFile]).toEqual([undefined, held.file]);
			expect(parent.notices?.filter(notice => notice.reason === "open-elsewhere")).toEqual([]);
			expect([subagent.error, subagent.sessionFile]).toEqual([undefined, held.child]);
		}, 120_000);

		it("takes over the lease of a holder that was killed, once it expired (control)", async () => {
			await using held = await heldRoot(adapter, url ?? "");
			await held.holder.kill();
			await until(async () => ((await held.db.leases(ID))[0]?.ageMs ?? 0) > BEAT.expiryMs + 250, 15_000, {
				what: "the dead holder's lease to expire",
			});
			const { opener, resumed } = await resumeChild(held);
			await using _opener = opener;
			const [after] = await held.db.leases(ID);
			expect([resumed.error, resumed.sessionFile, after?.pid, after?.holder === held.token]).toEqual([
				undefined,
				held.child,
				opener.pid,
				false,
			]);
		}, 90_000);

		it("takes over an expired lease whose pid now runs another process, which did not write the row", async () => {
			await using held = await heldRoot(adapter, url ?? "");
			await expire(held);
			// This test's own process: live, on this host, and not the process whose start mark the holder token carries.
			await held.db.sql(`UPDATE ${held.db.leaseTable} SET pid = @1 WHERE session_id = @2`, [process.pid, ID]);
			const { opener, resumed } = await resumeChild(held);
			await using _opener = opener;
			const [after] = await held.db.leases(ID);
			expect([resumed.error, resumed.sessionFile, after?.pid, after?.holder === held.token]).toEqual([
				undefined,
				held.child,
				opener.pid,
				false,
			]);
		}, 90_000);

		it("takes over an expired lease that names another host, though its pid here is the live holder", async () => {
			await using held = await heldRoot(adapter, url ?? "");
			await expire(held);
			await held.db.sql(`UPDATE ${held.db.leaseTable} SET host = @1 WHERE session_id = @2`, [
				`not-${os.hostname()}`,
				ID,
			]);
			const { opener, resumed } = await resumeChild(held);
			await using _opener = opener;
			const [after] = await held.db.leases(ID);
			expect([resumed.error, resumed.sessionFile, after?.pid, after?.holder === held.token]).toEqual([
				undefined,
				held.child,
				opener.pid,
				false,
			]);
		}, 90_000);

		// Two stores of ONE process, where the pid and the start mark of the row are this process's own: only the
		// leases this process still holds count as held (the owner decision of 2026-12-29).
		it("refuses an expired lease another store of this process still holds", async () => {
			await using db = await openLeaseDb(adapter as "postgres" | "mysql", url ?? "");
			const file = path.join(db.dir.path(), `2026-12-29T04-00-00-000Z_${ID}.jsonl`);
			const owner = await db.open({ lease: { expiryMs: 30_000, heartbeatMs: 10_000 } });
			await owner.writeText(file, transcript(ID, "held in this process", db.dir.path()));
			const release = await owner.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			const [row] = await db.leases(ID);
			expect([row?.host, row?.pid]).toEqual([os.hostname(), process.pid]);
			// The heartbeat lapses before the store's next beat, 10 s away: the row expires, the claim stays held.
			await db.sql(`UPDATE ${db.leaseTable} SET heartbeat_at = heartbeat_at - @1 WHERE session_id = @2`, [
				60_000,
				ID,
			]);
			const next = await db.open({ lease: BEAT });
			const taken = await next.acquireSessionClaim?.(ID, file, { waitMs: 2000 });
			const [after] = await db.leases(ID);
			expect({ taken: taken ?? null, holder: after?.holder, pid: after?.pid }).toEqual({
				taken: null,
				holder: row?.holder,
				pid: process.pid,
			});
			release?.();
		}, 60_000);

		it("takes over an expired lease of this process whose store let it go, its row left behind", async () => {
			await using db = await openLeaseDb(adapter as "postgres" | "mysql", url ?? "");
			const file = path.join(db.dir.path(), `2026-12-29T05-00-00-000Z_${ID}.jsonl`);
			const owner = await db.open({ lease: { expiryMs: 30_000, heartbeatMs: 10_000 } });
			await owner.writeText(file, transcript(ID, "let go in this process", db.dir.path()));
			const release = await owner.acquireSessionClaim?.(ID, file);
			expect(release).toBeFunction();
			const [row] = await db.leases(ID);
			release?.();
			await owner.drain();
			await until(async () => (await db.leases(ID)).length === 0, 10_000, { what: "the release to delete the row" });
			// The row a release left behind, as one whose delete gave up does: this process's pid and start mark on
			// a lease no store of it holds any more.
			const now = DB_NOW[adapter as "postgres" | "mysql"];
			await db.sql(
				`INSERT INTO ${db.leaseTable} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
					`VALUES (@1, @2, @3, @4, ${now} - @5, ${now} - @6)`,
				[ID, row?.holder ?? "", os.hostname(), process.pid, 60_000, 60_000],
			);
			const next = await db.open({ lease: BEAT });
			const taken = await next.acquireSessionClaim?.(ID, file, { waitMs: 2000 });
			const [after] = await db.leases(ID);
			expect({ taken: typeof taken, holderChanged: after?.holder !== row?.holder }).toEqual({
				taken: "function",
				holderChanged: true,
			});
			taken?.();
		}, 60_000);
	});
}
