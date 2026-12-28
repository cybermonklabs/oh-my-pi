import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { Process } from "@oh-my-pi/pi-natives";
import { errorMessage, withTimeout } from "@oh-my-pi/pi-utils";
import { killHeldGroup, spawnManagedChild, UnpinnedSpawnError } from "../../src/daemon/children";
import { readDaemonLedger } from "../../src/daemon/ledger";
import { daemonDbPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, projectScope, type UnitSnapshot } from "../../src/daemon/protocol";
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

/** A process's state, parent and process group from `/proc`, read apart from the daemon's own process checks. */
function procStat(
	pid: number,
	tid?: number,
): { comm: string; state: string; ppid: number; group: number; start: string } | undefined {
	let line: string;
	try {
		line = fs.readFileSync(tid === undefined ? `/proc/${pid}/stat` : `/proc/${pid}/task/${tid}/stat`, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const end = line.lastIndexOf(")");
	const fields = line.slice(end + 2).split(" ");
	const comm = line.slice(line.indexOf("(") + 1, end);
	return { comm, state: fields[0]!, ppid: Number(fields[1]), group: Number(fields[2]), start: fields[19]! };
}

/**
 * Record how `/proc` shows a group's leader at each numeric group signal the daemon sends. The
 * daemon must hold the leader unreaped there: running or a zombie, and still this process's child.
 */
function watchGroupSignals() {
	const realKillGroup = Process.killGroup.bind(Process);
	const signals: { pgid: number; leader: { state: string; ppid: number } | undefined }[] = [];
	const spy = spyOn(Process, "killGroup").mockImplementation((pgid, signal) => {
		const leader = procStat(pgid);
		signals.push({ pgid, leader: leader && { state: leader.state, ppid: leader.ppid } });
		return realKillGroup(pgid, signal);
	});
	return {
		signals,
		/** Signals sent while the group's leader was not this process's unreaped child. */
		unheld: () => signals.filter(signal => signal.leader?.ppid !== process.pid),
		restore: () => spy.mockRestore(),
	};
}

function refusePidWrites(): void {
	using db = new Database(daemonDbPath());
	db.run(`CREATE TRIGGER refuse_new_pid BEFORE INSERT ON units WHEN NEW.pid IS NOT NULL
		BEGIN SELECT RAISE(ABORT, 'test refused PID publication'); END`);
}

function testClient() {
	return { client: { connectionId: crypto.randomUUID(), pid: process.pid, build: "" }, closed: false, send() {} };
}

/** An in-process unit table over an isolated daemon dir, so the test can watch its calls. */
async function withUnitTable(
	run: (context: { harness: IsolatedDaemon; store: DaemonStore; table: UnitTable }) => Promise<void>,
): Promise<void> {
	const harness = await IsolatedDaemon.create();
	const store = DaemonStore.open(daemonDbPath());
	const table = new UnitTable({ store, modules: [], resumed: false, leaseGraceMs: 0, onLivenessChange() {} });
	try {
		await table.start();
		await run({ harness, store, table });
	} finally {
		try {
			await table.shutdown();
		} finally {
			store.close();
			await harness.dispose();
		}
	}
}

function readPidFile(file: string): number | undefined {
	return (fs.existsSync(file) && Number(fs.readFileSync(file, "utf8"))) || undefined;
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

	it.skipIf(process.platform !== "linux")(
		"kills the pipe process group, its leader held, before writing failure when its PID cannot be published",
		async () => {
			await withUnitTable(async ({ harness, store, table }) => {
				const marker = path.join(harness.dir, "group-member");
				const save = store.saveUnit.bind(store);
				let pids: [number, number] | undefined;
				let beforePidWrite: unknown;
				let beforeFailureWrite: unknown;
				const reapEntered = Promise.withResolvers<void>();
				const allowReap = Promise.withResolvers<void>();
				const realReap = natives.reapChild;
				const reap = spyOn(natives, "reapChild").mockImplementation(async pid => {
					if (pid === pids?.[0]) {
						reapEntered.resolve();
						await allowReap.promise;
					}
					return realReap(pid);
				});
				const intercept = spyOn(store, "saveUnit").mockImplementation(row => {
					if (row.pid !== undefined && pids === undefined) {
						const member = waitSync(() => readPidFile(marker), "the test command's group member");
						pids = [row.pid, member];
						harness.track(...pids);
						beforePidWrite = readDaemonLedger();
					}
					// The first write of the failed row is the one the ordering is about; a retry may repeat it.
					if (row.snapshot.state === "failed" && beforeFailureWrite === undefined) {
						beforeFailureWrite = {
							alive: pids?.map(pidAlive),
							leader: pids && procStat(pids[0]),
							ledger: readDaemonLedger(),
						};
					}
					save(row);
				});
				const groupSignals = watchGroupSignals();
				try {
					refusePidWrites();
					const opening = table
						.open(testClient(), {
							kind: "proc",
							scope: projectScope(harness.dir),
							key: "unrecorded",
							proc: shProc('sleep 90 & echo "$!" > group-member; wait', harness.dir),
							policy: { hold: "persist", restart: "always" },
							lease: false,
						})
						.then(() => undefined, errorMessage);
					try {
						await withTimeout(reapEntered.promise, 10_000, "the leader never reached native reap");
						expect(pids && procStat(pids[0])?.state).toBe("Z");
						expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 1 });
					} finally {
						allowReap.resolve();
					}
					const error = await opening;
					expect({
						error,
						aliveAfterOpen: pids?.map(pidAlive),
						leaderReaped:
							pids && (await until(() => (procStat(pids![0]) ? undefined : true), "the leader's reap")),
						beforePidWrite,
						beforeFailureWrite,
						unheldGroupSignals: groupSignals.unheld(),
						afterFailure: readDaemonLedger(),
						stored: store.loadUnits().find(row => row.key === "unrecorded")?.snapshot,
					}).toMatchObject({
						error: expect.stringContaining("test refused PID publication"),
						aliveAfterOpen: [false, false],
						leaderReaped: true,
						beforePidWrite: { readable: true, liveProjectUnits: 1 },
						beforeFailureWrite: {
							alive: [false, false],
							leader: undefined,
							ledger: { readable: true, liveProjectUnits: 1 },
						},
						unheldGroupSignals: [],
						afterFailure: { readable: true, liveProjectUnits: 0 },
						stored: {
							state: "failed",
							pids: [],
							exitReason: expect.stringContaining("test refused PID publication"),
						},
					});
				} finally {
					groupSignals.restore();
					intercept.mockRestore();
					reap.mockRestore();
				}
			});
		},
		45_000,
	);

	for (const mode of ["pty", "detached"] as const) {
		it(`keeps a ${mode} launch counted when its PID cannot be published`, async () => {
			await withUnitTable(async ({ harness, store, table }) => {
				const marker = path.join(harness.dir, "group-member");
				const save = store.saveUnit.bind(store);
				let leader: number | undefined;
				let beforePidWrite: unknown;
				const intercept = spyOn(store, "saveUnit").mockImplementation(row => {
					if (row.pid !== undefined && leader === undefined) {
						leader = row.pid;
						harness.track(
							row.pid,
							waitSync(() => readPidFile(marker), "the test command's group member"),
						);
						beforePidWrite = readDaemonLedger();
					}
					save(row);
				});
				try {
					refusePidWrites();
					const error = await table
						.open(testClient(), {
							kind: "proc",
							scope: projectScope(harness.dir),
							key: "unrecorded",
							proc: shProc('sleep 90 & echo "$!" > group-member; wait', harness.dir, { pty: mode === "pty" }),
							policy: { hold: mode === "detached" ? "detached" : "persist", restart: "always" },
							lease: false,
						})
						.then(() => undefined, errorMessage);
					expect({
						error,
						beforePidWrite,
						afterFailure: readDaemonLedger(),
						stored: store.loadUnits().find(row => row.key === "unrecorded")?.snapshot,
					}).toMatchObject({
						error: expect.stringContaining("test refused PID publication"),
						beforePidWrite: { readable: true, liveProjectUnits: 1 },
						afterFailure: { readable: true, liveProjectUnits: 1 },
						stored: { state: "running", pids: [] },
					});
				} finally {
					intercept.mockRestore();
				}
			});
		}, 45_000);
	}

	it.skipIf(process.platform !== "linux")(
		"kills a group member left running when the leader exits just before its PID write is refused",
		async () => {
			await withUnitTable(async ({ harness, store, table }) => {
				const memberFile = path.join(harness.dir, "member");
				const save = store.saveUnit.bind(store);
				let pids:
					| { leader: number; member: number; memberAtRefusal?: { state: string; group: number } }
					| undefined;
				const intercept = spyOn(store, "saveUnit").mockImplementation(row => {
					if (row.pid !== undefined && pids === undefined) {
						const member = waitSync(() => readPidFile(memberFile), "the group member's PID");
						pids = { leader: row.pid, member };
						harness.track(row.pid, member);
						fs.writeFileSync(path.join(harness.dir, "allow-leader-exit"), "");
						waitSync(() => (procLive(row.pid!) ? undefined : true), "the leader to exit");
						pids.memberAtRefusal = procStat(member);
					}
					save(row);
				});
				const groupSignals = watchGroupSignals();
				try {
					refusePidWrites();
					const error = await table
						.open(testClient(), {
							kind: "proc",
							scope: projectScope(harness.dir),
							key: "leader-exits",
							proc: shProc(
								'sleep 90 & echo "$!" > member; while [ ! -f allow-leader-exit ]; do sleep 0.02; done',
								harness.dir,
							),
							policy: { hold: "persist" },
							lease: false,
						})
						.then(() => undefined, errorMessage);
					expect({
						error,
						memberAtRefusal: pids?.memberAtRefusal,
						groupSignalsSent: groupSignals.signals.length > 0,
						unheldGroupSignals: groupSignals.unheld(),
						memberAlive: pids && procLive(pids.member),
						leaderReaped:
							pids && (await until(() => (procStat(pids!.leader) ? undefined : true), "the leader's reap")),
						afterFailure: readDaemonLedger(),
					}).toMatchObject({
						error: expect.stringContaining("test refused PID publication"),
						memberAtRefusal: { group: pids?.leader },
						groupSignalsSent: true,
						unheldGroupSignals: [],
						memberAlive: false,
						leaderReaped: true,
						afterFailure: { readable: true, liveProjectUnits: 0 },
					});
				} finally {
					groupSignals.restore();
					intercept.mockRestore();
				}
			});
		},
		45_000,
	);

	for (const refusePid of [false, true]) {
		it.skipIf(process.platform !== "linux" || !Bun.which("python3"))(
			`spares the unrelated process group a pipe joined before ${refusePid ? "its PID write was refused" : "an ordinary stop"}`,
			async () => {
				await withUnitTable(async ({ harness, store, table }) => {
					const neighbor = spawnManagedChild({
						application: "/bin/sleep",
						args: ["90"],
						env: {},
						cwd: harness.dir,
					});
					harness.track(neighbor.pid);
					const memberFile = path.join(harness.dir, "joined");
					const save = store.saveUnit.bind(store);
					let leader: number | undefined;
					const writes = spyOn(store, "saveUnit").mockImplementation(row => {
						if (row.pid !== undefined && leader === undefined) {
							leader = row.pid;
							harness.track(leader);
							waitSync(() => fs.existsSync(memberFile) || undefined, "the pipe to join the fixture group");
							expect(procStat(leader)?.group).toBe(neighbor.pid);
							expect(procLive(neighbor.pid)).toBe(true);
						}
						save(row);
					});
					try {
						if (refusePid) refusePidWrites();
						const opening = table.open(testClient(), {
							kind: "proc",
							scope: projectScope(harness.dir),
							key: "joined-before-stop",
							proc: shProc(
								`exec python3 -c 'import os,time; os.setpgid(0, ${neighbor.pid}); open("joined", "w").close(); time.sleep(90)'`,
								harness.dir,
							),
							policy: { hold: "persist" },
							lease: false,
						});
						if (refusePid) await expect(opening).rejects.toThrow("test refused PID publication");
						else {
							const { unit } = await opening;
							const result = await table.stop({ op: "stop", unit: unit.id, timeoutMs: 100 });
							expect(result.unit).toMatchObject({ state: "exited", pids: [] });
						}
						expect(procLive(neighbor.pid)).toBe(true);
						expect(leader).toBeDefined();
						expect(procStat(leader!)).toBeUndefined();
					} finally {
						writes.mockRestore();
						neighbor.kill("SIGKILL");
						await neighbor.exited;
					}
				});
			},
			45_000,
		);
	}

	it.skipIf(process.platform !== "linux")(
		"kills the successor of a pipe group member that exits during the refused PID cleanup scan",
		async () => {
			await withUnitTable(async ({ harness, store, table }) => {
				const memberFile = path.join(harness.dir, "member");
				const successorFile = path.join(harness.dir, "successor");
				const forkFile = path.join(harness.dir, "fork");
				let leader: number | undefined;
				let member: number | undefined;
				let successor: number | undefined;
				const save = store.saveUnit.bind(store);
				const writes = spyOn(store, "saveUnit").mockImplementation(row => {
					if (row.pid !== undefined && leader === undefined) {
						leader = row.pid;
						member = waitSync(() => readPidFile(memberFile), "the first group member");
						harness.track(leader, member);
						waitSync(() => (procStat(row.pid!)?.state === "Z" ? true : undefined), "the leader's exit");
					}
					save(row);
				});
				const readdir = fs.readdirSync;
				const lists = spyOn(fs, "readdirSync").mockImplementation(((...args: [string]) => {
					const entries = readdir(...args);
					if (
						args[0] === "/proc" &&
						successor === undefined &&
						member !== undefined &&
						entries.includes(String(member))
					) {
						fs.writeFileSync(forkFile, "");
						successor = waitSync(() => readPidFile(successorFile), "the successor");
						harness.track(successor);
						waitSync(() => (procLive(member!) ? undefined : true), "the first member's exit");
						expect(entries).not.toContain(String(successor));
						expect(procStat(successor)?.group).toBe(leader);
						expect(procLive(successor)).toBe(true);
					}
					return entries;
				}) as typeof fs.readdirSync);
				try {
					refusePidWrites();
					await expect(
						table.open(testClient(), {
							kind: "proc",
							scope: projectScope(harness.dir),
							key: "fork-during-scan",
							proc: shProc(
								'(while [ ! -f fork ]; do sleep 0.01; done; sleep 90 & echo "$!" > successor) & echo "$!" > member',
								harness.dir,
							),
							policy: { hold: "persist" },
							lease: false,
						}),
					).rejects.toThrow("test refused PID publication");
					expect({
						successorWasObserved: successor !== undefined,
						successorLive: successor !== undefined && procLive(successor),
					}).toEqual({
						successorWasObserved: true,
						successorLive: false,
					});
					expect(store.loadUnits().find(row => row.key === "fork-during-scan")?.snapshot).toMatchObject({
						state: "failed",
						pids: [],
					});
					expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 0 });
				} finally {
					lists.mockRestore();
					writes.mockRestore();
				}
			});
		},
		45_000,
	);

	it("reports a live legacy pipe as unreadable with or without a process pin", async () => {
		await withUnitTable(async ({ harness, table }) => {
			const { unit } = await table.open(testClient(), {
				kind: "proc",
				scope: projectScope(harness.dir),
				key: "legacy-row",
				proc: shProc("exec sleep 90", harness.dir),
				policy: { hold: "persist" },
				lease: false,
			});
			const pid = unit.pids[0]!;
			harness.track(pid);
			expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 1 });
			using db = new Database(daemonDbPath());
			db.run("UPDATE units SET snapshot = json_remove(snapshot, '$.processStart') WHERE id = ?", [unit.id]);
			expect(Process.fromPid(pid)?.status()).toBe(natives.ProcessStatus.Running);
			expect(readDaemonLedger()).toMatchObject({ readable: false, reason: expect.stringContaining(String(pid)) });
			const original = Process.fromPid.bind(Process);
			const pin = spyOn(Process, "fromPid").mockImplementation(candidate =>
				candidate === pid ? null : original(candidate),
			);
			try {
				expect(process.kill(pid, 0)).toBe(true);
				expect(readDaemonLedger()).toMatchObject({ readable: false, reason: expect.stringContaining(String(pid)) });
			} finally {
				pin.mockRestore();
			}
		});
	});

	for (const refuseStopping of [false, true]) {
		it.skipIf(process.platform !== "linux")(
			`counts a live pipe group during ordinary stop with the stopping row ${refuseStopping ? "refused" : "stored"}`,
			async () => {
				await withUnitTable(async ({ harness, store, table }) => {
					const { unit } = await table.open(testClient(), {
						kind: "proc",
						scope: projectScope(harness.dir),
						key: "stopping-group",
						proc: shProc(
							`trap 'exit 0' TERM; (trap '' TERM; : > member-ready; exec sleep 90) & echo "$!" > member; wait`,
							harness.dir,
						),
						policy: { hold: "persist" },
						lease: false,
					});
					const leader = unit.pids[0]!;
					const member = await until(() => readPidFile(path.join(harness.dir, "member")), "the member PID");
					harness.track(leader, member);
					await until(
						() => fs.existsSync(path.join(harness.dir, "member-ready")) || undefined,
						"the member's TERM trap",
					);
					expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 1 });
					using db = new Database(daemonDbPath());
					if (refuseStopping) {
						db.run(`CREATE TRIGGER refuse_stopping BEFORE INSERT ON units
						WHEN json_extract(NEW.snapshot, '$.state') = 'stopping'
						BEGIN SELECT RAISE(ABORT, 'test refused stopping write'); END`);
					}
					const stopping = table.stop({ op: "stop", unit: unit.id, timeoutMs: 3_000 });
					try {
						await until(
							() => (procStat(leader)?.state === "Z" && procLive(member)) || undefined,
							"the zombie leader with a live member",
						);
						expect(procStat(member)?.group).toBe(leader);
						expect(store.loadUnits().find(row => row.id === unit.id)?.snapshot).toMatchObject({
							state: refuseStopping ? "running" : "stopping",
							pids: [leader],
						});
						expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 1 });
					} finally {
						if (refuseStopping) db.run("DROP TRIGGER refuse_stopping");
						await stopping;
					}
					expect(procLive(member)).toBe(false);
					expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 0 });
				});
			},
			45_000,
		);
	}

	it.skipIf(process.platform !== "linux")(
		"counts the original live group after a pipe leader exits on its own",
		async () => {
			await withUnitTable(async ({ harness, table }) => {
				const { unit } = await table.open(testClient(), {
					kind: "proc",
					scope: projectScope(harness.dir),
					key: "natural-group-exit",
					proc: shProc('sleep 90 & echo "$!" > member; wait', harness.dir),
					policy: { hold: "persist" },
					lease: false,
				});
				const leader = unit.pids[0]!;
				const member = await until(() => readPidFile(path.join(harness.dir, "member")), "the group member");
				harness.track(leader, member);
				const memberPin = Process.fromPid(member)!;
				const realRead = fs.readdirSync;
				const hiddenTasks = spyOn(fs, "readdirSync").mockImplementation(((...args: [string]) => {
					// Some procfs implementations hide the task directory when the leader exits.
					if (args[0] === `/proc/${leader}/task`)
						throw Object.assign(new Error("test hid the exited leader's tasks"), { code: "ENOENT" });
					return realRead(...args);
				}) as typeof fs.readdirSync);
				try {
					try {
						Process.fromPid(leader)?.signal(os.constants.signals.SIGKILL);
						await until(() => !procLive(leader) || undefined, "the leader's exit");
						expect(procStat(member)?.group).toBe(leader);
						expect(procLive(member)).toBe(true);
						expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 1 });
						expect(procStat(leader)?.state).toBe("Z");
					} finally {
						memberPin.signal(os.constants.signals.SIGKILL);
					}
					const exited = await table.wait({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 5_000 });
					expect(exited.matched).toBe(true);
					expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 0 });
				} finally {
					hiddenTasks.mockRestore();
				}
			});
		},
		45_000,
	);

	it.skipIf(process.platform !== "linux")(
		"cleans up a pending stop's original group after the leader exits without a fresh pin",
		async () => {
			await withUnitTable(async ({ harness, store, table }) => {
				const { unit } = await table.open(testClient(), {
					kind: "proc",
					scope: projectScope(harness.dir),
					key: "pending-group",
					proc: shProc('sleep 90 & echo "$!" > member; wait', harness.dir),
					policy: { hold: "persist" },
					lease: false,
				});
				const leader = unit.pids[0]!;
				const member = await until(() => readPidFile(path.join(harness.dir, "member")), "the group member");
				harness.track(leader, member);
				const realPin = Process.fromPid.bind(Process);
				const retained = realPin(leader)!;
				const pin = spyOn(Process, "fromPid").mockImplementation(pid => (pid === leader ? null : realPin(pid)));
				try {
					const stopped = await table.stop({ op: "stop", unit: unit.id, timeoutMs: 0 });
					expect(stopped.unit.state).toBe("stopping");
					expect(procStat(member)?.group).toBe(leader);
					expect(procLive(member)).toBe(true);
					retained.signal(os.constants.signals.SIGKILL);
					const terminal = await until(
						() => store.loadUnits().find(row => row.id === unit.id && row.snapshot.state === "exited"),
						"the terminal stop row",
					);
					expect({ pids: terminal.snapshot.pids, memberLive: procLive(member), leader: procStat(leader) }).toEqual(
						{
							pids: [],
							memberLive: false,
							leader: undefined,
						},
					);
					expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 0 });
				} finally {
					pin.mockRestore();
				}
			});
		},
		45_000,
	);

	it.skipIf(process.platform !== "linux" || !Bun.which("python3"))(
		"keeps the leader held while a post-termination group scan is unreadable",
		async () => {
			await withUnitTable(async ({ harness, store, table }) => {
				const { unit } = await table.open(testClient(), {
					kind: "proc",
					scope: projectScope(harness.dir),
					key: "unreadable-group",
					proc: shProc("exec sleep 90", harness.dir),
					policy: { hold: "persist" },
					lease: false,
				});
				const leader = unit.pids[0]!;
				harness.track(leader);
				const marker = path.join(harness.dir, "joined");
				const readdir = fs.readdirSync;
				let member: Bun.Subprocess | undefined;
				const scan = spyOn(fs, "readdirSync").mockImplementation(((...args: [string]) => {
					if (args[0] !== "/proc") return readdir(...args);
					if (!member) {
						expect(procStat(leader)?.state).toBe("Z");
						member = Bun.spawn(
							[
								"python3",
								"-c",
								`import os,time; os.setpgid(0, ${leader}); open("joined", "w").close(); time.sleep(90)`,
							],
							{
								cwd: harness.dir,
								stdio: ["ignore", "ignore", "inherit"],
							},
						);
						waitSync(() => fs.existsSync(marker) || undefined, "a live member in the exiting leader's group");
						expect(procStat(member.pid)?.group).toBe(leader);
					}
					throw Object.assign(new Error("fixture cannot enumerate proc"), { code: "EMFILE" });
				}) as typeof fs.readdirSync);
				try {
					await expect(table.stop({ op: "stop", unit: unit.id, timeoutMs: 150 })).rejects.toThrow();
					const waited = await table.wait({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 250 });
					expect(member).toBeDefined();
					expect(procLive(member!.pid)).toBe(true);
					expect({
						terminal: waited.matched,
						leader: procStat(leader)?.state,
						row: store.loadUnits().find(row => row.id === unit.id)?.snapshot.state,
						ledger: readDaemonLedger(),
					}).toEqual({
						terminal: false,
						leader: "Z",
						row: "stopping",
						ledger: { readable: true, liveProjectUnits: 1 },
					});
				} finally {
					scan.mockRestore();
					try {
						await table.stop({ op: "stop", unit: unit.id, timeoutMs: 2_000 });
					} finally {
						if (member && procLive(member.pid)) member.kill("SIGKILL");
						await member?.exited;
					}
				}
			});
		},
		45_000,
	);

	describe.skipIf(process.platform !== "linux")("a pipe leader held unreaped while its group is signalled", () => {
		const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

		it.skipIf(!Bun.which("python3"))(
			"kills an unpinned leader that moved away from its original group, and spares that other group",
			async () => {
				await withUnitTable(async ({ harness }) => {
					const neighbor = spawnManagedChild({ application: "/bin/sleep", args: ["90"], env, cwd: harness.dir });
					const realPin = Process.fromPid.bind(Process);
					const realSpawn = natives.spawnRaw;
					let leader: number | undefined;
					let member: number | undefined;
					const marker = path.join(harness.dir, "member");
					harness.track(neighbor.pid);
					const pin = spyOn(Process, "fromPid").mockImplementation(pid => (pid === leader ? null : realPin(pid)));
					const spawn = spyOn(natives, "spawnRaw").mockImplementation(options => {
						const raw = realSpawn(options);
						leader = raw.pid;
						member = waitSync(() => readPidFile(marker), "a moved leader and a member in its original group");
						harness.track(leader, member);
						expect(procStat(leader)?.group).toBe(neighbor.pid);
						expect(procStat(member)?.group).toBe(leader);
						expect(procLive(leader) && procLive(member) && procLive(neighbor.pid)).toBe(true);
						return raw;
					});
					let refusal: UnpinnedSpawnError | undefined;
					try {
						try {
							spawnManagedChild({
								application: Bun.which("python3")!,
								args: [
									"-c",
									`import os,time
member = os.fork()
if member == 0:
 time.sleep(90)
 os._exit(0)
os.setpgid(0, ${neighbor.pid})
open("member", "w").write(str(member))
time.sleep(90)`,
								],
								env,
								cwd: harness.dir,
							});
						} catch (error) {
							if (!(error instanceof UnpinnedSpawnError)) throw error;
							refusal = error;
						}
						expect(refusal?.pid).toBe(leader);
						await until(() => !procLive(member!) || undefined, "the original group member's exit");
						const cleanup = await withTimeout(
							refusal!.cleanup,
							5_000,
							"the unpinned leader was not reaped",
						).catch(() => false);
						expect({ cleanup, leaderLive: procLive(leader!), neighborLive: procLive(neighbor.pid) }).toEqual({
							cleanup: true,
							leaderLive: false,
							neighborLive: true,
						});
						expect(procStat(leader!)).toBeUndefined();
					} finally {
						pin.mockRestore();
						spawn.mockRestore();
						if (leader !== undefined && procLive(leader)) realPin(leader)?.signal(os.constants.signals.SIGKILL);
						await refusal?.cleanup;
						neighbor.kill("SIGKILL");
						await neighbor.exited;
					}
				});
			},
			45_000,
		);

		it("sends no signal by number once the leader's reap is asked for", async () => {
			const child = spawnManagedChild(
				{ application: "/bin/sh", args: ["-c", "exit 0"], env, cwd: os.tmpdir() },
				{ holdLaunch: true },
			);
			await until(() => (child.running ? undefined : true), "the held leader's exit");
			const leaderWhileHeld = procStat(child.pid)?.state;
			const kills = spyOn(process, "kill");
			try {
				child.releaseLaunch();
				child.kill("SIGKILL");
				expect({
					leaderWhileHeld,
					signalsToTheNumber: kills.mock.calls.filter(([pid]) => Math.abs(Number(pid)) === child.pid),
				}).toEqual({ leaderWhileHeld: "Z", signalsToTheNumber: [] });
			} finally {
				kills.mockRestore();
			}
			expect(await child.exited).toEqual({ exitCode: 0, signal: undefined });
		}, 30_000);

		it("counts a member whose state cannot be read as live, and skips one that vanished", async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-held-group-"));
			// The leader exits at once and stays held unreaped; its group keeps one live member.
			const spawnGroup = (name: string) =>
				spawnManagedChild(
					{ application: "/bin/sh", args: ["-c", `sleep 90 & echo "$!" > ${name}`], env, cwd: dir },
					{ holdLaunch: true },
				);
			const groups = { vanished: spawnGroup("vanished"), unreadable: spawnGroup("unreadable") };
			const members: number[] = [];
			const readFileSync = fs.readFileSync;
			const cleanupWithFailedRead = async (name: keyof typeof groups, code: string) => {
				const member = await until(() => readPidFile(path.join(dir, name)), `the ${name} group member`);
				members.push(member);
				await until(
					() => (procStat(groups[name].pid)?.state === "Z" ? true : undefined),
					`the ${name} leader's exit`,
				);
				const statFile = `/proc/${member}/stat`;
				const reads = spyOn(fs, "readFileSync").mockImplementation(((
					...args: Parameters<typeof fs.readFileSync>
				) => {
					if (args[0] === statFile) throw Object.assign(new Error(`${code}: ${statFile}`), { code });
					return readFileSync(...args);
				}) as typeof fs.readFileSync);
				// The member must stay listed: a killed one is reaped and leaves `/proc`, which proves nothing.
				const kills = spyOn(Process, "killGroup").mockReturnValue(true);
				try {
					const stopped = killHeldGroup(groups[name].pid, 300, name);
					if (code === "ENOENT") await stopped;
					else {
						await expect(stopped).rejects.toThrow();
						expect(kills.mock.calls).toContainEqual([groups[name].pid, os.constants.signals.SIGKILL]);
					}
				} finally {
					kills.mockRestore();
					reads.mockRestore();
				}
				expect(procStat(member)?.group).toBe(groups[name].pid);
				expect(procLive(member)).toBe(true);
			};
			try {
				await cleanupWithFailedRead("vanished", "ENOENT");
				await cleanupWithFailedRead("unreadable", "EMFILE");
			} finally {
				for (const member of members) Process.fromPid(member)?.signal(os.constants.signals.SIGKILL);
				for (const child of Object.values(groups)) {
					child.releaseLaunch();
					await child.exited;
				}
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}, 30_000);

		it("keeps a failed-pin pipe launch counted until its group is gone and its leader is reaped", async () => {
			await withUnitTable(async ({ harness, store, table }) => {
				const marker = path.join(harness.dir, "group-member");
				const realSpawnRaw = natives.spawnRaw;
				const spawned: number[] = [];
				let member: number | undefined;
				const spawnRaw = spyOn(natives, "spawnRaw").mockImplementation(options => {
					const raw = realSpawnRaw(options);
					spawned.push(raw.pid);
					member = waitSync(() => readPidFile(marker), "the member before the pin attempt");
					harness.track(raw.pid, member);
					expect(procStat(member)?.group).toBe(raw.pid);
					expect(procLive(member)).toBe(true);
					return raw;
				});
				// No pin can be taken, as with no descriptor left, for the launch and for the stop after it.
				const fromPid = spyOn(Process, "fromPid").mockReturnValue(null);
				const kill = process.kill.bind(process);
				let memberAtKill: boolean | undefined;
				const initialKill = spyOn(process, "kill").mockImplementation((pid, signal) => {
					if (pid !== -(spawned[0] ?? 0) || signal !== "SIGKILL") return kill(pid, signal);
					memberAtKill = member !== undefined && procLive(member);
					// Keep the member live past the first signal so reaping the leader alone proves nothing.
					return kill(-pid, signal);
				});
				// The reap of the killed child waits for the work this turn has queued: a failure written
				// without waiting for the reap finds the child unreaped.
				const realReap = natives.reapChild;
				const reap = spyOn(natives, "reapChild").mockImplementation(async pid => {
					const nextTurn = Promise.withResolvers<void>();
					setImmediate(nextTurn.resolve);
					await nextTurn.promise;
					return realReap(pid);
				});
				const save = store.saveUnit.bind(store);
				let leaderAtFailureWrite: unknown = "not written";
				let memberAtFailureWrite: boolean | undefined;
				const intercept = spyOn(store, "saveUnit").mockImplementation(row => {
					if (row.snapshot.state === "failed" && leaderAtFailureWrite === "not written") {
						leaderAtFailureWrite = spawned[0] === undefined ? "no spawn" : procStat(spawned[0]);
						memberAtFailureWrite = member !== undefined && procLive(member);
					}
					save(row);
				});
				let opened: UnitSnapshot | undefined;
				try {
					({ unit: opened } = await table.open(testClient(), {
						kind: "proc",
						scope: projectScope(harness.dir),
						key: "unpinned",
						proc: shProc('sleep 90 & echo "$!" > group-member; wait', harness.dir),
						policy: { hold: "persist", restart: "no" },
						lease: false,
					}));
					await table.stop({ op: "stop", unit: opened.id, timeoutMs: 1_000 }).catch(errorMessage);
				} finally {
					fromPid.mockRestore();
					initialKill.mockRestore();
					spawnRaw.mockRestore();
					intercept.mockRestore();
					reap.mockRestore();
				}
				const [leader] = spawned;
				expect(member).toBeDefined();
				expect({
					spawns: spawned.length,
					state: opened?.state,
					exitReasonNamesTheLeader: leader !== undefined && opened?.exitReason?.includes(String(leader)),
					memberAtKill,
					memberAtFailureWrite,
					leaderAtFailureWrite,
					leaderAfterStop: leader === undefined ? "no spawn" : procStat(leader),
					memberAlive: member !== undefined && procLive(member),
					afterFailure: readDaemonLedger(),
				}).toEqual({
					spawns: 1,
					state: "failed",
					exitReasonNamesTheLeader: true,
					memberAtKill: true,
					memberAtFailureWrite: false,
					leaderAtFailureWrite: undefined,
					leaderAfterStop: undefined,
					memberAlive: false,
					afterFailure: { readable: true, liveProjectUnits: 0 },
				});
			});
		}, 45_000);

		it("keeps a stopping pipe leader unreaped until no member of its group is left", async () => {
			await withUnitTable(async ({ harness, table }) => {
				const marker = path.join(harness.dir, "group-member");
				const { unit } = await table.open(testClient(), {
					kind: "proc",
					scope: projectScope(harness.dir),
					key: "stop-holds",
					proc: shProc(`(trap '' TERM; exec sleep 90) & echo "$!" > group-member; wait`, harness.dir),
					policy: { hold: "persist" },
					lease: false,
				});
				const leader = unit.pids[0]!;
				const member = await until(() => readPidFile(marker), "the TERM-ignoring group member");
				harness.track(leader, member);
				let samples = 0;
				const reapedBeforeMember: number[] = [];
				let sampling = true;
				// Kernel process state has no event to await: sample it while the real stop runs.
				const sampler = (async () => {
					while (sampling) {
						samples++;
						if (procStat(leader) === undefined && procLive(member)) reapedBeforeMember.push(samples);
						await Bun.sleep(5);
					}
				})();
				try {
					await table.stop({ op: "stop", unit: unit.id, timeoutMs: 2_000 });
				} finally {
					sampling = false;
					await sampler;
				}
				expect({
					sampled: samples > 10,
					reapedBeforeMember,
					leader: procStat(leader),
					memberAlive: procLive(member),
				}).toEqual({ sampled: true, reapedBeforeMember: [], leader: undefined, memberAlive: false });
			});
		}, 45_000);
	});

	const cc = Bun.which("cc");
	for (const mainThreadExits of [false, true]) {
		it.skipIf(process.platform !== "linux" || !cc)(
			`counts a live thread in the launch group with its main thread ${mainThreadExits ? "exited" : "active"}`,
			async () => {
				const { daemon, conn } = await TestDaemon.start();
				let memberRef: Process | null = null;
				try {
					const source = path.join(import.meta.dir, "../fixtures/daemon-threaded-worker.c");
					const binary = path.join(daemon.root, "threaded-worker");
					const built = Bun.spawnSync([cc!, "-pthread", "-o", binary, source]);
					if (!built.success) throw new Error(`Could not compile the worker: ${built.stderr.toString()}`);
					const { unit } = await conn.openProc(
						"thread-ledger",
						shProc(
							`./threaded-worker ${mainThreadExits ? "" : "join"} & echo "$!" > member; while [ ! -f exit-leader ]; do sleep 0.04; done`,
							daemon.root,
						),
						{ scope: projectScope(daemon.root), policy: { hold: "persist" }, lease: false },
					);
					const leader = unit.pids[0]!;
					const member = await until(() => readPidFile(path.join(daemon.root, "member")), "member PID");
					memberRef = Process.fromPid(member);
					const tid = await until(() => readPidFile(path.join(daemon.root, "thread-id")), "worker thread ID");
					expect(tid).not.toBe(member);
					const thread = procStat(member, tid);
					expect(thread?.group).toBe(leader);
					await until(
						() => procStat(member)?.state === (mainThreadExits ? "Z" : "S") || undefined,
						"expected main-thread state",
					);
					await Bun.write(path.join(daemon.root, "exit-leader"), "");
					await until(() => {
						const state = procStat(leader)?.state;
						return state === "Z" || state === undefined || undefined;
					}, "pipe leader exit");
					const waited = await conn.request({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 500 });
					expect(procStat(member, tid)).toMatchObject({ group: leader, start: thread?.start });
					expect(memberRef?.status()).toBe(natives.ProcessStatus.Running);
					expect({
						matched: waited.matched,
						state: waited.unit.state,
						leader: procStat(leader)?.state,
						ledger: readFrom(daemon.dir),
					}).toEqual({
						matched: false,
						state: "running",
						leader: "Z",
						ledger: { readable: true, liveProjectUnits: 1 },
					});
					if (mainThreadExits) {
						const realRead = fs.readFileSync;
						const fault = spyOn(fs, "readFileSync").mockImplementation(((...args: [string, "utf8"]) => {
							if (args[0] === `/proc/${member}/task/${tid}/stat`)
								throw Object.assign(new Error("test could not read thread state"), { code: "EMFILE" });
							return realRead(...args);
						}) as typeof fs.readFileSync);
						try {
							expect(readFrom(daemon.dir)).toMatchObject({ readable: false, reason: expect.any(String) });
						} finally {
							fault.mockRestore();
						}
					}
					await Bun.write(path.join(daemon.root, "exit-thread"), "");
					const terminal = await conn.request({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 8_000 });
					expect(terminal).toMatchObject({ matched: true, unit: { state: "exited", pids: [] } });
					expect(procStat(leader)).toBeUndefined();
					expect(readFrom(daemon.dir)).toEqual({ readable: true, liveProjectUnits: 0 });
				} finally {
					await Bun.write(path.join(daemon.root, "exit-thread"), "");
					if (memberRef?.status() === natives.ProcessStatus.Running) {
						memberRef.signal(os.constants.signals.SIGKILL);
						await memberRef.waitForExit({ timeoutMs: 5_000 });
					}
					await daemon.dispose();
				}
			},
			60_000,
		);
	}

	for (const timing of ["before census", "during reader census", "during daemon census"] as const) {
		it.skipIf(process.platform !== "linux" || !cc)(
			`holds a pipe leader when its worker thread execs ${timing}`,
			async () => {
				await withUnitTable(async ({ harness, store, table }) => {
					const source = path.join(import.meta.dir, "../fixtures/daemon-threaded-worker.c");
					const binary = path.join(harness.dir, "threaded-worker");
					const built = Bun.spawnSync([cc!, "-pthread", "-o", binary, source]);
					if (!built.success) throw new Error(`Could not compile the worker: ${built.stderr.toString()}`);
					const { unit } = await table.open(testClient(), {
						kind: "proc",
						key: "thread-exec",
						scope: projectScope(harness.dir),
						proc: shProc(
							'./threaded-worker exec & echo "$!" > member; while [ ! -f exit-leader ]; do sleep 0.04; done',
							harness.dir,
						),
						policy: { hold: "persist" },
						lease: false,
					});
					const leader = unit.pids[0]!;
					harness.track(leader);
					const member = await until(() => readPidFile(path.join(harness.dir, "member")), "member PID");
					harness.track(member);
					const worker = Process.fromPid(member)!;
					const tid = await until(() => readPidFile(path.join(harness.dir, "thread-id")), "worker thread ID");
					const main = await until(() => {
						const stat = procStat(member);
						return stat?.state === "Z" ? stat : undefined;
					}, "main thread exit");
					expect(tid).not.toBe(member);
					expect(procStat(member, tid)?.group).toBe(leader);
					let firstListing: string[] | undefined;
					const execWorker = () => {
						fs.writeFileSync(path.join(harness.dir, "exec-thread"), "");
						waitSync(() => (procStat(member)?.comm === "sleep" ? true : undefined), "sibling thread exec");
					};
					const list = fs.readdirSync;
					const execDuringScan = () =>
						spyOn(fs, "readdirSync").mockImplementation(((dir: string) => {
							const entries = list(dir);
							// Keep unrelated processes from changing the census while procfs reports the real group.
							if (dir === "/proc")
								return entries.filter(
									entry => /^\d+$/.test(entry) && procStat(Number(entry))?.group === leader,
								);
							if (!firstListing && dir === `/proc/${member}/task`) {
								firstListing = entries;
								execWorker();
							}
							return entries;
						}) as typeof fs.readdirSync);
					let scan: ReturnType<typeof execDuringScan> | undefined;
					try {
						if (timing === "before census") execWorker();
						if (timing === "during daemon census") scan = execDuringScan();
						await Bun.write(path.join(harness.dir, "exit-leader"), "");
						await until(() => !procLive(leader) || undefined, "pipe leader exit");
						if (timing === "during reader census") scan = execDuringScan();
						const waited =
							timing === "during daemon census"
								? await table.wait({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 650 })
								: undefined;
						const ledger = readDaemonLedger();
						scan?.mockRestore();
						scan = undefined;
						if (timing !== "before census")
							expect(firstListing).toEqual(expect.arrayContaining([String(member), String(tid)]));
						expect(procStat(member, tid)).toBeUndefined();
						expect(procStat(member)).toMatchObject({ comm: "sleep", group: leader, start: main.start });
						expect(worker.status()).toBe(natives.ProcessStatus.Running);
						expect({
							ledger,
							leader: procStat(leader)?.state,
							stored: store.loadUnits().find(row => row.id === unit.id)?.snapshot.state,
							waited: waited?.matched,
						}).toEqual({
							ledger:
								!ledger.readable && timing !== "before census"
									? { readable: false, reason: expect.stringMatching(/\S/) }
									: { readable: true, liveProjectUnits: 1 },
							leader: "Z",
							stored: "running",
							waited: timing === "during daemon census" ? false : undefined,
						});
						expect(worker.signal(os.constants.signals.SIGKILL)).toBe(true);
						const terminal = await table.wait({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 8_000 });
						expect(terminal).toMatchObject({ matched: true, unit: { state: "exited", pids: [] } });
						expect(procStat(leader)).toBeUndefined();
						expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 0 });
					} finally {
						scan?.mockRestore();
						if (worker.status() === natives.ProcessStatus.Running) worker.signal(os.constants.signals.SIGKILL);
					}
				});
			},
			25_000,
		);
	}

	for (const memberSurvives of [false, true]) {
		it.skipIf(process.platform !== "linux")(
			`reports a recorded pipe after daemon replacement with ${memberSurvives ? "a live member and no leader" : "an empty group"}`,
			async () => {
				const { daemon, conn } = await TestDaemon.start();
				let memberRef: Process | null = null;
				try {
					const oldDaemon = daemon.pid;
					const { unit } = await conn.openProc(
						"replacement-pipe",
						shProc('sleep 90 & echo "$!" > member; while [ ! -f exit-leader ]; do sleep 0.04; done', daemon.root),
						{ scope: projectScope(daemon.root), policy: { hold: "persist" }, lease: false },
					);
					const leader = unit.pids[0]!;
					const member = await until(() => readPidFile(path.join(daemon.root, "member")), "member PID");
					memberRef = Process.fromPid(member);
					expect(memberRef?.status()).toBe(natives.ProcessStatus.Running);
					const start = procStat(member)?.start;
					expect(start).toBeTruthy();
					expect(procStat(member)?.group).toBe(leader);
					const stored = () => readStoredUnits(daemon.dbPath).find(row => row.id === unit.id);
					expect(unit.processStart).toBeTruthy();
					expect(stored()).toMatchObject({
						pid: leader,
						snapshot: { state: "running", processStart: unit.processStart },
					});
					if (!memberSurvives) {
						using db = new Database(daemon.dbPath);
						db.run(`CREATE TRIGGER refuse_pipe_exit BEFORE INSERT ON units
							WHEN NEW.key = 'replacement-pipe' AND json_extract(NEW.snapshot, '$.state') = 'exited'
							BEGIN SELECT RAISE(ABORT, 'test refused pipe exit'); END`);
						memberRef!.signal(os.constants.signals.SIGKILL);
						expect(await memberRef!.waitForExit({ timeoutMs: 5_000 })).toBe(true);
						await until(() => procStat(member) === undefined || undefined, "reaped group member");
					}
					await Bun.write(path.join(daemon.root, "exit-leader"), "");
					if (memberSurvives) {
						await until(() => procStat(leader)?.state === "Z" || undefined, "unreaped pipe leader");
						expect(readFrom(daemon.dir)).toEqual({ readable: true, liveProjectUnits: 1 });
					} else {
						await until(() => procStat(leader) === undefined || undefined, "reaped pipe leader");
					}
					await daemon.kill();
					await until(() => procStat(leader) === undefined || undefined, "absent pipe leader");
					expect(stored()).toMatchObject({ pid: leader, snapshot: { state: "running" } });
					if (!memberSurvives) {
						using db = new Database(daemon.dbPath);
						db.run("DROP TRIGGER refuse_pipe_exit");
					}
					const withoutDaemon = readFrom(daemon.dir);
					const replacement = await daemon.spawn();
					expect(daemon.pid).not.toBe(oldDaemon);
					const restored = await replacement.describe(unit.id);
					const after = readFrom(daemon.dir);
					if (memberSurvives) {
						expect(procStat(member)).toMatchObject({ group: leader, start });
						expect(memberRef!.status()).toBe(natives.ProcessStatus.Running);
						const groupId = new RegExp(`\\b${leader}\\b`);
						expect({ withoutDaemon, after, state: restored.state, stored: stored()?.snapshot.state }).toEqual({
							withoutDaemon: { readable: false, reason: expect.stringMatching(groupId) },
							after: { readable: false, reason: expect.stringMatching(groupId) },
							state: "running",
							stored: "running",
						});
						expect(memberRef!.signal(os.constants.signals.SIGKILL)).toBe(true);
						await until(() => stored()?.snapshot.state === "exited" || undefined, "the drained group to settle");
						expect(readFrom(daemon.dir)).toEqual({ readable: true, liveProjectUnits: 0 });
					} else {
						expect(memberRef!.status()).not.toBe(natives.ProcessStatus.Running);
						expect(restored.state).toBe("exited");
						expect(withoutDaemon).toEqual({ readable: true, liveProjectUnits: 0 });
						expect(after).toEqual({ readable: true, liveProjectUnits: 0 });
					}
				} finally {
					if (memberRef?.status() === natives.ProcessStatus.Running) {
						memberRef.signal(os.constants.signals.SIGKILL);
						await memberRef.waitForExit({ timeoutMs: 5_000 });
					}
					await daemon.dispose();
				}
			},
			60_000,
		);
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
			// This reason is part of the wire contract.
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
		expect(readFrom(daemon.dir)).toMatchObject({ readable: false });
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
		expect(readFrom(daemon.dir)).toMatchObject({ readable: false });
	} finally {
		await daemon.dispose();
	}
});
