import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { readDaemonLedger } from "../../src/daemon/ledger";
import { daemonDbPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, projectScope } from "../../src/daemon/protocol";
import { DaemonStore, readStoredUnits } from "../../src/daemon/store";
import { UnitTable } from "../../src/daemon/units";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { type DaemonConn, pidAlive, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

function readFrom(dir: string, tcp?: string) {
	const oldDir = process.env[DAEMON_DIR_ENV];
	const oldTcp = process.env[DAEMON_TCP_ENV];
	process.env[DAEMON_DIR_ENV] = dir;
	if (tcp === undefined) delete process.env[DAEMON_TCP_ENV];
	else process.env[DAEMON_TCP_ENV] = tcp;
	try {
		return readDaemonLedger();
	} finally {
		if (oldDir === undefined) delete process.env[DAEMON_DIR_ENV];
		else process.env[DAEMON_DIR_ENV] = oldDir;
		if (oldTcp === undefined) delete process.env[DAEMON_TCP_ENV];
		else process.env[DAEMON_TCP_ENV] = oldTcp;
	}
}

function openProjectProc(daemon: TestDaemon, conn: DaemonConn) {
	return conn.openProc("project-svc", shProc("exec sleep 90", daemon.root), {
		scope: projectScope(daemon.root),
		policy: { hold: "detached" },
		lease: false,
	});
}

describe.skipIf(process.platform === "win32")("daemon ledger with a live daemon", () => {
	it("counts a restart waiting in backoff after the previous process has exited", async () => {
		const harness = await IsolatedDaemon.create();
		const store = DaemonStore.open(daemonDbPath());
		const table = new UnitTable({
			store,
			modules: [],
			resumed: false,
			leaseGraceMs: 0,
			restartBackoffBaseMs: 60_000,
			onLivenessChange() {},
		});
		try {
			await table.start();
			const { unit } = await table.open(
				{ client: { connectionId: crypto.randomUUID(), pid: process.pid, build: "" }, closed: false, send() {} },
				{
					kind: "proc",
					scope: projectScope(harness.dir),
					key: "restart",
					proc: shProc("exit 17", harness.dir),
					policy: { hold: "persist", restart: "on-failure" },
					lease: false,
				},
			);
			const row = await until(
				() => store.loadUnits().find(row => row.id === unit.id && row.snapshot.state === "restarting"),
				"a persisted restart backoff",
			);
			expect(row).toMatchObject({ pid: undefined, snapshot: { pids: [], exitCode: 17 } });
			expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 1 });
		} finally {
			try {
				await table.shutdown();
			} finally {
				store.close();
				await harness.dispose();
			}
		}
	}, 45_000);

	it("counts a launch whose failure could not be written until a replacement daemon settles it", async () => {
		const { daemon, conn } = await TestDaemon.start();
		try {
			{
				using db = new Database(daemon.dbPath);
				db.run(`CREATE TRIGGER refuse_pid_or_failure BEFORE INSERT ON units
					WHEN NEW.pid IS NOT NULL OR json_extract(NEW.snapshot, '$.state') = 'failed'
					BEGIN SELECT RAISE(ABORT, 'test refused PID or failure'); END`);
			}
			await expect(openProjectProc(daemon, conn)).rejects.toThrow("test refused PID or failure");
			const row = readStoredUnits(daemon.dbPath).find(row => row.key === "project-svc");
			expect(row).toMatchObject({ pid: undefined, snapshot: { state: "running", pids: [] } });
			await daemon.kill();
			const beforeRestore = readFrom(daemon.dir);
			const replacement = await daemon.spawn();
			expect(await replacement.describe(row!.id)).toMatchObject({
				state: "exited",
				pids: [],
				exitReason: "daemon exited",
			});
			await replacement.close();
			expect({ beforeRestore, afterRestore: readFrom(daemon.dir) }).toEqual({
				beforeRestore: { readable: true, liveProjectUnits: 1 },
				afterRestore: { readable: true, liveProjectUnits: 0 },
			});
		} finally {
			await daemon.dispose();
		}
	}, 60_000);

	for (const mode of ["pipe", "pty", "detached"] as const) {
		it(`kills the ${mode} process group before writing failure when its PID cannot be published`, async () => {
			const harness = await IsolatedDaemon.create();
			const store = DaemonStore.open(daemonDbPath());
			const table = new UnitTable({
				store,
				modules: [],
				resumed: false,
				leaseGraceMs: 0,
				onLivenessChange() {},
			});
			const marker = path.join(harness.dir, "group-member");
			const save = store.saveUnit.bind(store);
			let pids: [number, number] | undefined;
			let beforePidWrite: unknown;
			let beforeFailureWrite: unknown;
			const intercept = spyOn(store, "saveUnit").mockImplementation(row => {
				if (row.pid !== undefined && pids === undefined) {
					const deadline = performance.now() + 5_000;
					let member = 0;
					while (!member && performance.now() < deadline) {
						if (fs.existsSync(marker)) member = Number(fs.readFileSync(marker, "utf8"));
						if (!member) Bun.sleepSync(10);
					}
					if (!member) throw new Error("The test command did not report its group member");
					pids = [row.pid, member];
					for (const pid of pids) harness.track(pid);
					beforePidWrite = readDaemonLedger();
				}
				if (row.snapshot.state === "failed") {
					beforeFailureWrite = { alive: pids?.map(pidAlive), ledger: readDaemonLedger() };
				}
				save(row);
			});
			try {
				await table.start();
				{
					using db = new Database(daemonDbPath());
					db.run(`CREATE TRIGGER refuse_new_pid BEFORE INSERT ON units WHEN NEW.pid IS NOT NULL
						BEGIN SELECT RAISE(ABORT, 'test refused PID publication'); END`);
				}
				const error = await table
					.open(
						{
							client: { connectionId: crypto.randomUUID(), pid: process.pid, build: "" },
							closed: false,
							send() {},
						},
						{
							kind: "proc",
							scope: projectScope(harness.dir),
							key: "unrecorded",
							proc: shProc('sleep 90 & echo "$!" > group-member; wait', harness.dir, { pty: mode === "pty" }),
							policy: { hold: mode === "detached" ? "detached" : "persist", restart: "always" },
							lease: false,
						},
					)
					.then(() => undefined, errorMessage);
				expect({
					error,
					aliveAfterOpen: pids?.map(pidAlive),
					beforePidWrite,
					beforeFailureWrite,
					afterFailure: readDaemonLedger(),
					stored: store.loadUnits().find(row => row.key === "unrecorded")?.snapshot,
				}).toMatchObject({
					error: expect.stringContaining("test refused PID publication"),
					aliveAfterOpen: [false, false],
					beforePidWrite: { readable: true, liveProjectUnits: 1 },
					beforeFailureWrite: { alive: [false, false], ledger: { readable: true, liveProjectUnits: 1 } },
					afterFailure: { readable: true, liveProjectUnits: 0 },
					stored: {
						state: "failed",
						pids: [],
						exitReason: expect.stringContaining("test refused PID publication"),
					},
				});
			} finally {
				intercept.mockRestore();
				try {
					await table.shutdown();
				} finally {
					store.close();
					await harness.dispose();
				}
			}
		}, 45_000);
	}

	it("counts a surviving project process across daemon replacement without a connected reader", async () => {
		const { daemon, conn } = await TestDaemon.start();
		try {
			const { unit } = await openProjectProc(daemon, conn);
			await conn.close();
			const before = readFrom(daemon.dir);
			const daemonPid = daemon.pid;
			await daemon.kill();
			expect(pidAlive(unit.pids[0])).toBe(true);
			const withoutDaemon = readFrom(daemon.dir);
			const replacement = await daemon.spawn();
			expect(daemon.pid).not.toBe(daemonPid);
			expect((await replacement.describe(unit.id)).pids).toEqual(unit.pids);
			await replacement.close();
			const after = readFrom(daemon.dir);
			const stopper = await daemon.connect();
			await stopper.request({ op: "stop", unit: unit.id, timeoutMs: 1_000 });
			await stopper.close();
			expect({ before, withoutDaemon, after, stopped: readFrom(daemon.dir) }).toEqual({
				before: { readable: true, liveProjectUnits: 1 },
				withoutDaemon: { readable: true, liveProjectUnits: 1 },
				after: { readable: true, liveProjectUnits: 1 },
				stopped: { readable: true, liveProjectUnits: 0 },
			});
		} finally {
			await daemon.dispose();
		}
	}, 60_000);

	it("sees a runtime directory created after the first read and ignores global processes", async () => {
		const daemon = await TestDaemon.create();
		try {
			const before = readFrom(daemon.dir);
			const conn = await daemon.spawn();
			const { unit } = await openProjectProc(daemon, conn);
			const global = await conn.openProc("global-svc", shProc("exec sleep 90", daemon.root), {
				policy: { hold: "persist" },
			});
			await conn.close();
			expect(pidAlive(unit.pids[0])).toBe(true);
			expect(pidAlive(global.unit.pids[0])).toBe(true);
			expect({ before, after: readFrom(daemon.dir) }).toEqual({
				before: { readable: true, liveProjectUnits: 0 },
				after: { readable: true, liveProjectUnits: 1 },
			});
		} finally {
			await daemon.dispose();
		}
	}, 60_000);

	it("excludes a stale running row after its process dies with the daemon down", async () => {
		const { daemon, conn } = await TestDaemon.start();
		try {
			const { unit } = await openProjectProc(daemon, conn);
			await daemon.kill();
			const pid = unit.pids[0];
			expect(pidAlive(pid)).toBe(true);
			process.kill(pid, "SIGKILL");
			await until(() => (pidAlive(pid) ? undefined : true), `pid ${pid} to exit`);
			expect(readStoredUnits(daemon.dbPath).find(row => row.id === unit.id)).toMatchObject({
				pid,
				snapshot: { state: "running" },
			});
			expect(readFrom(daemon.dir)).toEqual({ readable: true, liveProjectUnits: 0 });
		} finally {
			await daemon.dispose();
		}
	}, 60_000);

	it("excludes a live PID whose start time does not match the stored process", async () => {
		const { daemon, conn } = await TestDaemon.start();
		try {
			const { unit } = await openProjectProc(daemon, conn);
			await daemon.kill();
			{
				using db = new Database(daemon.dbPath);
				db.run("UPDATE units SET pid_started_at = 1 WHERE id = ?", [unit.id]);
			}
			expect(pidAlive(unit.pids[0])).toBe(true);
			expect(readFrom(daemon.dir)).toEqual({ readable: true, liveProjectUnits: 0 });
		} finally {
			await daemon.dispose();
		}
	}, 60_000);
});

it("reports a remote daemon with no local store as unreadable", async () => {
	const daemon = await TestDaemon.create();
	try {
		expect(readFrom(daemon.dir, "127.0.0.1:9999")).toEqual({
			readable: false,
			reason: "daemon state unreadable: remote daemon",
		});
	} finally {
		await daemon.dispose();
	}
});

it("reports a non-SQLite daemon store as unreadable", async () => {
	const daemon = await TestDaemon.create();
	try {
		await Bun.write(path.join(daemon.dir, "daemon.db"), "this is not a database");
		expect(readFrom(daemon.dir)).toMatchObject({
			readable: false,
			reason: expect.stringMatching(/^daemon state unreadable: .+/),
		});
	} finally {
		await daemon.dispose();
	}
});

it("reports an SQLite database without the daemon schema as unreadable", async () => {
	const daemon = await TestDaemon.create();
	try {
		await Bun.write(daemon.dbPath, "");
		{
			using db = new Database(daemon.dbPath);
			db.run("CREATE TABLE other (id INTEGER PRIMARY KEY)");
		}
		expect(readFrom(daemon.dir)).toMatchObject({
			readable: false,
			reason: expect.stringMatching(/^daemon state unreadable: .+/),
		});
	} finally {
		await daemon.dispose();
	}
});
