import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { killLeftoverGroup } from "../../src/daemon/children";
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

/** A process's state and process group from `/proc`, read apart from the daemon's own process checks. */
function procStat(pid: number): { state: string; group: number; start: string } | undefined {
	let line: string;
	try {
		line = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
	return { state: fields[0]!, group: Number(fields[2]), start: fields[19]! };
}

function procLive(pid: number): boolean {
	const state = procStat(pid)?.state;
	return state !== undefined && state !== "Z" && state !== "X";
}

function waitSync<T>(probe: () => T | undefined, what: string): T {
	const deadline = performance.now() + 5_000;
	while (performance.now() < deadline) {
		const result = probe();
		if (result !== undefined) return result;
		Bun.sleepSync(10);
	}
	throw new Error(`Timed out waiting for ${what}`);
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
				// The first write of the failed row is the one the ordering is about; a retry may repeat it.
				if (row.snapshot.state === "failed" && beforeFailureWrite === undefined) {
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

	it.skipIf(process.platform !== "linux")(
		"kills a group member left running when the leader exits just before its PID write is refused",
		async () => {
			const harness = await IsolatedDaemon.create();
			const store = DaemonStore.open(daemonDbPath());
			const table = new UnitTable({
				store,
				modules: [],
				resumed: false,
				leaseGraceMs: 0,
				onLivenessChange() {},
			});
			const memberFile = path.join(harness.dir, "member");
			const save = store.saveUnit.bind(store);
			let pids: { leader: number; member: number; memberAtRefusal?: { state: string; group: number } } | undefined;
			const intercept = spyOn(store, "saveUnit").mockImplementation(row => {
				if (row.pid !== undefined && pids === undefined) {
					const member = waitSync(() => {
						const text = fs.existsSync(memberFile) ? fs.readFileSync(memberFile, "utf8") : "";
						return Number(text) || undefined;
					}, "the group member's PID");
					pids = { leader: row.pid, member };
					harness.track(row.pid);
					harness.track(member);
					fs.writeFileSync(path.join(harness.dir, "allow-leader-exit"), "");
					waitSync(() => (procLive(row.pid!) ? undefined : true), "the leader to exit");
					pids.memberAtRefusal = procStat(member);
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
							key: "leader-exits",
							proc: shProc(
								'sleep 90 & echo "$!" > member; while [ ! -f allow-leader-exit ]; do sleep 0.02; done',
								harness.dir,
							),
							policy: { hold: "detached" },
							lease: false,
						},
					)
					.then(() => undefined, errorMessage);
				expect({
					error,
					memberAtRefusal: pids?.memberAtRefusal,
					memberAlive: pids && procLive(pids.member),
					afterFailure: readDaemonLedger(),
				}).toMatchObject({
					error: expect.stringContaining("test refused PID publication"),
					memberAtRefusal: { group: pids?.leader },
					memberAlive: false,
					afterFailure: { readable: true, liveProjectUnits: 0 },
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
		},
		45_000,
	);

	describe.skipIf(process.platform !== "linux")("leftover group cleanup after the leader exits", () => {
		/**
		 * A process group whose leader has exited but is not reaped (its parent, a `sleep`, never waits),
		 * so the leader's PID stays held, while a member of the group runs on.
		 */
		async function exitedLeaderGroup(dir: string) {
			const leaderScript =
				'sleep 90 & echo "$$ $!" > group; until [ "$(cat /proc/$PPID/comm)" = sleep ]; do sleep 0.01; done';
			const keeper = Bun.spawn(["sh", "-c", `setsid sh -c '${leaderScript}' & exec sleep 60`], {
				cwd: dir,
				detached: true,
				stdio: ["ignore", "ignore", "ignore"],
			});
			const [leader, member] = await until(() => {
				const text = fs.existsSync(path.join(dir, "group")) ? fs.readFileSync(path.join(dir, "group"), "utf8") : "";
				const pids = text.trim().split(" ").map(Number);
				return pids.length === 2 && procStat(pids[0]!)?.state === "Z" ? pids : undefined;
			}, "the group leader to exit");
			return { keeper, leader: leader!, member: member! };
		}

		/** The start mark of a process that has exited, as a leader other than the PID's holder. */
		async function exitedProcessMark(): Promise<string> {
			const gone = Bun.spawn(["sleep", "30"], { stdio: ["ignore", "ignore", "ignore"] });
			const mark = Process.fromPid(gone.pid)?.startMark;
			gone.kill("SIGKILL");
			await gone.exited;
			if (!mark) throw new Error("No start mark for a live child");
			return mark;
		}

		async function withDir(run: (dir: string, cleanup: (fn: () => void) => void) => Promise<void>) {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-leftover-"));
			const cleanups: (() => void)[] = [];
			try {
				await run(dir, fn => cleanups.push(fn));
			} finally {
				for (const fn of cleanups.reverse()) fn();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}

		function retire(pid: number, keeper?: { kill(signal?: number | NodeJS.Signals): void }) {
			return () => {
				Process.fromPid(pid)?.signal(os.constants.signals.SIGKILL);
				keeper?.kill("SIGKILL");
			};
		}

		it("kills a member when the PID is still held by the leader's own unreaped exit", async () => {
			await withDir(async (dir, cleanup) => {
				const group = await exitedLeaderGroup(dir);
				cleanup(retire(group.member, group.keeper));
				const leaderMark = Process.fromPid(group.leader)?.startMark ?? undefined;
				await killLeftoverGroup(group.leader, leaderMark, 2_000, "launch");
				expect({ leaderMark: typeof leaderMark, memberAlive: procLive(group.member) }).toEqual({
					leaderMark: "string",
					memberAlive: false,
				});
			});
		}, 30_000);

		it("leaves alone a group whose PID holder started at another mark than the exited leader", async () => {
			await withDir(async (dir, cleanup) => {
				const otherLeaderMark = await exitedProcessMark();
				const group = await exitedLeaderGroup(dir);
				cleanup(retire(group.member, group.keeper));
				await killLeftoverGroup(group.leader, otherLeaderMark, 500, "launch");
				expect(procStat(group.member)).toMatchObject({
					state: expect.not.stringMatching(/^[ZX]$/),
					group: group.leader,
				});
			});
		}, 30_000);

		it("leaves alone the group of a running process that holds the exited leader's PID", async () => {
			await withDir(async (dir, cleanup) => {
				const holder = Bun.spawn(["sh", "-c", 'sleep 90 & echo "$!" > member; wait'], {
					cwd: dir,
					detached: true,
					stdio: ["ignore", "ignore", "ignore"],
				});
				const member = await until(() => {
					const text = fs.existsSync(path.join(dir, "member"))
						? fs.readFileSync(path.join(dir, "member"), "utf8")
						: "";
					return Number(text) || undefined;
				}, "the holder's group member");
				cleanup(retire(member, holder));
				// No leader mark: the PID could not be pinned at spawn, so only the running holder can tell.
				await killLeftoverGroup(holder.pid, undefined, 500, "launch");
				expect({ holder: procLive(holder.pid), member: procStat(member) }).toMatchObject({
					holder: true,
					member: { state: expect.not.stringMatching(/^[ZX]$/), group: holder.pid },
				});
			});
		}, 30_000);
	});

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

	it.skipIf(process.platform !== "linux")(
		"counts a PID by the kernel start mark the daemon stored, not by wall-clock start time",
		async () => {
			const { daemon, conn } = await TestDaemon.start();
			try {
				const { unit } = await openProjectProc(daemon, conn);
				const pid = unit.pids[0]!;
				await daemon.kill();
				using db = new Database(daemon.dbPath);
				const original = db
					.query<{ snapshot: string; pid_started_at: number }, [string]>(
						"SELECT snapshot, pid_started_at FROM units WHERE id = ?",
					)
					.get(unit.id)!;
				const proc = procStat(pid);
				const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
				expect(JSON.parse(original.snapshot).processStart).toBe(`${bootId}:${proc?.start}`);
				const recorded = readFrom(daemon.dir);
				db.run("UPDATE units SET snapshot = json_set(snapshot, '$.processStart', ?) WHERE id = ?", [
					`${bootId}:${BigInt(proc!.start) + 1n}`,
					unit.id,
				]);
				const otherStartMark = readFrom(daemon.dir);
				db.run("UPDATE units SET snapshot = ?, pid_started_at = ? WHERE id = ?", [
					original.snapshot,
					original.pid_started_at + 5_000,
					unit.id,
				]);
				const clockSkew = readFrom(daemon.dir);
				// The same process ran throughout: same start ticks, still alive.
				expect({ start: procStat(pid)?.start, live: procLive(pid) }).toEqual({ start: proc?.start, live: true });
				expect({ recorded, otherStartMark, clockSkew }).toEqual({
					recorded: { readable: true, liveProjectUnits: 1 },
					otherStartMark: { readable: true, liveProjectUnits: 0 },
					clockSkew: { readable: true, liveProjectUnits: 1 },
				});
			} finally {
				await daemon.dispose();
			}
		},
		60_000,
	);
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
