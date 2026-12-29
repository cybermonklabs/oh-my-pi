// Integration tests of UnitTable and DaemonClient after a wall-clock step (an NTP step
// after resume, a VM restore, or `date -s`). Forward step: a running proc unit stays running
// in `list`, `stop` stops it, and a restarted UnitTable recovers a detached unit as running
// using the kernel start mark rather than wall-clock age. Backward step: `wait`, unit uptime
// for restart backoff, and `DaemonClient`'s wait for a spawned daemon all use the monotonic
// clock (`performance.now()`).
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { daemonClient } from "../../src/daemon/client";
import { daemonDbPath } from "../../src/daemon/paths";
import { GLOBAL_SCOPE, type UnitSnapshot } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

const KEY = "clockstep";
const STEP_MS = 5_000;

function signalReaches(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function ended(pid: number): Promise<void> {
	while (signalReaches(pid)) await Bun.sleep(20);
}

function stepTheWallClock(byMs = STEP_MS): { undo(): void } {
	const realNow = Date.now.bind(Date);
	const spy = spyOn(Date, "now").mockImplementation(() => realNow() + byMs);
	return { undo: () => spy.mockRestore() };
}

function makeConnection(): UnitConnection {
	return { client: { connectionId: crypto.randomUUID(), pid: process.pid, build: "" }, closed: false, send() {} };
}

async function startTable(options: { restartBackoffBaseMs?: number } = {}) {
	const store = DaemonStore.open(daemonDbPath());
	const table = new UnitTable({
		store,
		modules: [],
		resumed: false,
		leaseGraceMs: 5_000,
		restartBackoffBaseMs: options.restartBackoffBaseMs,
		onLivenessChange() {},
	});
	await table.start();
	return { store, table };
}

/** A served `list`: the server refreshes every unit (liveness, detached exits) before it lists. */
async function snapshotOf(table: UnitTable): Promise<UnitSnapshot | undefined> {
	await table.refresh();
	const listed = table.list({ op: "list", kind: "proc", scope: GLOBAL_SCOPE });
	return listed.units.find(unit => unit.key === KEY);
}

async function startSleep(table: UnitTable, conn: UnitConnection, cwd: string, detached: boolean): Promise<number> {
	const opened = await table.open(conn, {
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key: KEY,
		proc: {
			application: process.execPath,
			args: ["-e", "setInterval(() => {}, 60_000);"],
			env: {},
			cwd,
			pty: false,
		},
		policy: detached
			? { hold: "detached", idleMs: 0, onIdle: "stop", restart: "no", survive: "detached" }
			: { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		lease: false,
		awaitReady: false,
	});
	const pid = opened.unit.pids[0];
	if (pid === undefined) throw new Error("the unit has no pid");
	return pid;
}

describe("daemon unit table after a forward step of the wall clock", () => {
	for (const detached of [true, false]) {
		it(`lists and stops a ${detached ? "detached" : "pipe"} unit started before the step`, async () => {
			const harness = await IsolatedDaemon.create();
			const projectDir = path.join(harness.dir, "project");
			await fs.mkdir(projectDir);
			const { store, table } = await startTable();
			const conn = makeConnection();
			let pid: number | undefined;
			try {
				pid = await startSleep(table, conn, projectDir, detached);
				harness.track(pid);
				const before = (await snapshotOf(table))?.state;
				const stepped = stepTheWallClock();
				try {
					const after = (await snapshotOf(table))?.state;
					const aliveAfterList = signalReaches(pid);
					const stopped = await table.stop({
						op: "stop",
						unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
						timeoutMs: 1_000,
					});
					await ended(pid);
					expect({ before, after, aliveAfterList }).toEqual({
						before: "running",
						after: "running",
						aliveAfterList: true,
					});
					// Windows reports TerminateProcess's exit code, not a Unix signal exit.
					if (process.platform === "win32") expect(["exited", "failed"]).toContain(stopped.unit.state);
					else expect(stopped.unit.state).toBe("exited");
				} finally {
					stepped.undo();
				}
			} finally {
				await table.shutdown();
				store.close();
				await harness.dispose();
			}
		}, 30_000);
	}

	it("recovers a detached unit that runs on across the step as running", async () => {
		const harness = await IsolatedDaemon.create();
		const projectDir = path.join(harness.dir, "project");
		await fs.mkdir(projectDir);
		let pid: number | undefined;
		{
			const { store, table } = await startTable();
			try {
				pid = await startSleep(table, makeConnection(), projectDir, true);
				harness.track(pid);
			} finally {
				await table.shutdown();
				store.close();
			}
		}
		const stepped = stepTheWallClock();
		const { store, table } = await startTable();
		try {
			const recovered = (await snapshotOf(table))?.state;
			const aliveAfterRecovery = signalReaches(pid);
			await table.stop({
				op: "stop",
				unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
				timeoutMs: 1_000,
			});
			await ended(pid);
			expect({ recovered, aliveAfterRecovery }).toEqual({ recovered: "running", aliveAfterRecovery: true });
		} finally {
			stepped.undo();
			await table.shutdown();
			store.close();
			await harness.dispose();
		}
	}, 30_000);
});

describe("daemon unit table and client after a backward step of the wall clock", () => {
	it("times a wait on the monotonic clock: the step does not hold it past its timeout", async () => {
		const harness = await IsolatedDaemon.create();
		const projectDir = path.join(harness.dir, "project");
		await fs.mkdir(projectDir);
		const { store, table } = await startTable();
		let stepped: { undo(): void } | undefined;
		try {
			const pid = await startSleep(table, makeConnection(), projectDir, false);
			harness.track(pid);
			const waiting = table.wait({
				op: "wait",
				unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
				for: "exit",
				timeoutMs: 1_000,
			});
			await Bun.sleep(200);
			stepped = stepTheWallClock(-60_000);
			const held = Bun.sleep(15_000).then(() => "held" as const);
			const waited = await Promise.race([waiting, held]);
			if (waited === "held") throw new Error("the wait did not end");
			expect({ matched: waited.matched, state: waited.unit.state }).toEqual({
				matched: false,
				state: "running",
			});
		} finally {
			stepped?.undo();
			await table.shutdown();
			store.close();
			await harness.dispose();
		}
	}, 30_000);

	it("times a unit's uptime on the monotonic clock: a quick crash after the step is corrected is a crash", async () => {
		const BACKOFF_BASE_MS = 100;
		const harness = await IsolatedDaemon.create();
		const projectDir = path.join(harness.dir, "project");
		await fs.mkdir(projectDir);
		const { store, table } = await startTable({ restartBackoffBaseMs: BACKOFF_BASE_MS });
		const conn = makeConnection();
		try {
			const stepped = stepTheWallClock(-60_000);
			try {
				await table.open(conn, {
					kind: "proc",
					scope: GLOBAL_SCOPE,
					key: KEY,
					proc: {
						application: process.execPath,
						args: ["-e", "process.stdin.once('data', () => process.exit(1)); setInterval(() => {}, 60_000);"],
						env: {},
						cwd: projectDir,
						pty: false,
					},
					policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "on-failure", survive: "exec" },
					lease: true,
					awaitReady: false,
				});
			} finally {
				stepped.undo();
			}
			await table.send({
				op: "send",
				unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
				data: "exit\n",
			});
			let restart: RegExpMatchArray | null = null;
			while (restart === null) {
				const logs = await table.logs({
					op: "logs",
					unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
					lines: 50,
					head: false,
					follow: false,
					timeoutMs: 1_000,
				});
				restart = logs.text.match(/restarting in (\d+)ms/);
				if (restart === null) await Bun.sleep(20);
			}
			expect(Number(restart[1])).toBe(BACKOFF_BASE_MS * 2);
		} finally {
			await table
				.stop({
					op: "stop",
					unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
					timeoutMs: 1_000,
				})
				.catch(() => undefined);
			await table.shutdown();
			store.close();
			await harness.dispose();
		}
	}, 30_000);

	it("times the client's wait for the daemon it started on the monotonic clock: the step does not hold it", async () => {
		const harness = await IsolatedDaemon.create();
		const realSpawn = Bun.spawn;
		let stepped: { undo(): void } | undefined;
		const nonListeningChild = () => {
			if (!stepped) {
				setTimeout(() => {
					stepped = stepTheWallClock(-60_000);
				}, 200);
			}
			return realSpawn([process.execPath, "-e", ""], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		};
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation(nonListeningChild as unknown as typeof Bun.spawn);
		const breakawaySpy =
			process.platform === "win32"
				? spyOn(natives, "spawnBreakaway").mockImplementation(() => nonListeningChild().pid)
				: undefined;
		try {
			const failed = daemonClient().then(
				() => "connected",
				(error: Error) => error.message,
			);
			const held = Bun.sleep(25_000).then(() => "held");
			expect(await Promise.race([failed, held])).toStartWith("The omp daemon did not answer at");
		} finally {
			spawnSpy.mockRestore();
			breakawaySpy?.mockRestore();
			stepped?.undo();
			await harness.dispose();
		}
	}, 40_000);
});
