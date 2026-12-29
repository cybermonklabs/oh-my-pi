// Real platform-clock integration tests: fake timers cannot reproduce a wall-clock
// step while native processes, daemon IPC and monotonic deadlines keep running.
import { describe, expect, it, spyOn } from "bun:test";
import * as natives from "@oh-my-pi/pi-natives";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { daemonClient, probeDaemon } from "../../src/daemon/client";
import type { DaemonClient, UnitSnapshot } from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const NAME = "clockstep";
const STEP_MS = 5_000;

function signalReaches(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Until the child ended and was reaped; the test runner bounds the wait. */
async function ended(pid: number): Promise<void> {
	while (signalReaches(pid)) await Bun.sleep(20);
}

async function startDaemon(): Promise<{ client: DaemonClient; finished: Promise<void> }> {
	const finished = startDaemonFromEnvironment();
	let ended = false;
	let failure: unknown;
	void finished.then(
		() => {
			ended = true;
		},
		error => {
			ended = true;
			failure = error;
		},
	);
	const client = await waitFor(async () => {
		// A probe never spawns or reconnects to a replacement daemon.
		const client = await probeDaemon();
		if (!ended && client?.welcome.daemon.pid === process.pid) return client;
		// A holder may have acquired the lock before its listener is ready.
		if (!client && (!ended || daemonLockHeld())) return undefined;
		const holder = client?.welcome.daemon.pid;
		const other = holder !== undefined && holder !== process.pid ? natives.Process.fromPid(holder) : null;
		try {
			if (holder !== undefined && holder !== process.pid) {
				await client?.request({ op: "shutdown" }).catch(() => undefined);
			}
		} finally {
			client?.close();
		}
		await waitFor(
			() => !daemonLockHeld() && other?.status() !== natives.ProcessStatus.Running,
			`refused daemon's scope and process ${holder ?? "none"} to end`,
			5_000,
		);
		throw failure ?? new Error(`In-process daemon did not claim its scope: process ${holder ?? "none"} held it`);
	}, "in-process daemon to listen");
	return { client, finished };
}

async function withDaemon(body: (client: DaemonClient, projectDir: string) => Promise<void>): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	try {
		const { client, finished } = await startDaemon();
		try {
			await body(client, isolated.dir);
		} finally {
			await client.request({ op: "stop", unit: NAME, timeoutMs: 1_000 }).catch(() => undefined);
			await client.request({ op: "shutdown" }).catch(() => undefined);
			client.close();
			await finished;
		}
	} finally {
		process.title = previousTitle;
		await isolated.dispose();
	}
}

async function snapshotOf(client: DaemonClient): Promise<UnitSnapshot | undefined> {
	const { units } = await client.request({ op: "list" });
	return units.find(unit => unit.key === NAME);
}

async function startSleep(client: DaemonClient, projectDir: string, detached: boolean): Promise<number> {
	const started = await client.open({
		kind: "proc",
		scope: { kind: "project", dir: projectDir },
		key: NAME,
		proc: {
			application: process.execPath,
			args: ["-e", "setInterval(() => {}, 60_000);"],
			env: {},
			cwd: projectDir,
			pty: false,
		},
		policy: { hold: "persist", restart: "no", survive: detached ? "detached" : "exec" },
	});
	const pid = started.unit.pids[0];
	if (pid === undefined) throw new Error("the service has no pid");
	return pid;
}

function stepTheWallClock(byMs = STEP_MS): { undo(): void } {
	const realNow = Date.now.bind(Date);
	const spy = spyOn(Date, "now").mockImplementation(() => realNow() + byMs);
	return { undo: () => spy.mockRestore() };
}

describe("daemon after a forward step of the wall clock", () => {
	for (const detached of [true, false]) {
		it(`lists and stops a ${detached ? "detached" : "pipe"} service started before the step`, async () => {
			await withDaemon(async (client, projectDir) => {
				const pid = await startSleep(client, projectDir, detached);
				const before = (await snapshotOf(client))?.state;
				const stepped = stepTheWallClock();
				try {
					const after = (await snapshotOf(client))?.state;
					const aliveAfterList = signalReaches(pid);
					const stopped = await client.request({ op: "stop", unit: NAME, timeoutMs: 1_000 });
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
					if (signalReaches(pid)) process.kill(pid, "SIGKILL");
				}
			});
		}, 30_000);
	}

	it("recovers a detached service that runs on across the step as running", async () => {
		const isolated = await IsolatedDaemon.create();
		const previousTitle = process.title;
		let pid: number | undefined;
		try {
			const first = await startDaemon();
			try {
				pid = await startSleep(first.client, isolated.dir, true);
			} finally {
				await first.client.request({ op: "shutdown" });
				first.client.close();
				await first.finished;
			}
			const stepped = stepTheWallClock();
			let second: { client: DaemonClient; finished: Promise<void> } | undefined;
			try {
				second = await startDaemon();
				const recovered = (await snapshotOf(second.client))?.state;
				const aliveAfterRecovery = signalReaches(pid);
				await second.client.request({ op: "stop", unit: NAME, timeoutMs: 1_000 });
				await ended(pid);
				expect({ recovered, aliveAfterRecovery }).toEqual({ recovered: "running", aliveAfterRecovery: true });
			} finally {
				stepped.undo();
				if (second) {
					await second.client.request({ op: "shutdown" }).catch(() => undefined);
					second.client.close();
					await second.finished;
				}
			}
		} finally {
			if (pid !== undefined && signalReaches(pid)) process.kill(pid, "SIGKILL");
			process.title = previousTitle;
			await isolated.dispose();
		}
	}, 30_000);
});

describe("daemon and client after a backward step of the wall clock", () => {
	it("times a wait on the monotonic clock: the step does not hold it past its timeout", async () => {
		await withDaemon(async (client, projectDir) => {
			const pid = await startSleep(client, projectDir, false);
			const waiting = client.request({ op: "wait", unit: NAME, for: "exit", timeoutMs: 1_000 });
			// Let the real server enter its wait before moving only the wall clock.
			await Bun.sleep(200);
			const stepped = stepTheWallClock(-60_000);
			try {
				const waited = await withTimeout(waiting, 15_000, "the wait did not end");
				expect({ timedOut: !waited.matched, state: waited.unit.state }).toEqual({
					timedOut: true,
					state: "running",
				});
			} finally {
				stepped.undo();
				if (signalReaches(pid)) process.kill(pid, "SIGKILL");
			}
		});
	}, 30_000);

	it("times a service's uptime on the monotonic clock: a quick crash after the step is corrected is a crash", async () => {
		await withDaemon(async (client, projectDir) => {
			const stepped = stepTheWallClock(-60_000);
			try {
				await client.open({
					kind: "proc",
					scope: { kind: "project", dir: projectDir },
					key: NAME,
					proc: {
						application: process.execPath,
						args: ["-e", "process.stdin.once('data', () => process.exit(1)); setInterval(() => {}, 60_000);"],
						env: {},
						cwd: projectDir,
						pty: false,
					},
					policy: { hold: "persist", restart: "on-failure", survive: "exec" },
				});
			} finally {
				stepped.undo();
			}
			await client.request({ op: "send", unit: NAME, data: "exit\n" });
			let restart: RegExpMatchArray | null = null;
			while (restart === null) {
				const logs = await client.request({
					op: "logs",
					unit: NAME,
					lines: 50,
					head: false,
					follow: false,
					timeoutMs: 1_000,
				});
				restart = logs.text.match(/restarting in (\d+)ms/);
				if (restart === null) await Bun.sleep(20);
			}
			// The unified daemon's base is 1 s. A wall-clock uptime resets the
			// crash count and incorrectly reports 1 s rather than twice that base.
			expect(Number(restart[1])).toBe(1_000 * 2);
		});
	}, 30_000);

	it("times the client's wait for the daemon it started on the monotonic clock: the step does not hold it", async () => {
		const isolated = await IsolatedDaemon.create();
		const realSpawn = Bun.spawn;
		const realBreakaway = natives.spawnBreakaway;
		let stepped: { undo(): void } | undefined;
		let stepTimer: NodeJS.Timeout | undefined;
		const scheduleStep = (): void => {
			if (stepTimer) return;
			stepTimer = setTimeout(() => {
				stepped = stepTheWallClock(-60_000);
			}, 200);
		};
		// Windows uses the native breakaway seam; Unix uses Bun.spawn.
		// Both replacements bind no endpoint and keep the real 10 s dial deadline.
		const breakawaySpy = spyOn(natives, "spawnBreakaway").mockImplementation(options => {
			scheduleStep();
			return realBreakaway({ ...options, application: process.execPath, args: ["-e", ""] });
		});
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			scheduleStep();
			return realSpawn([process.execPath, "-e", ""], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		}) as unknown as typeof Bun.spawn);
		try {
			const failed = daemonClient("startup-only").then(
				client => {
					client.close();
					return "connected";
				},
				(error: Error) => error.message,
			);
			expect(await withTimeout(failed, 25_000, "held")).toStartWith("The omp daemon did not answer");
		} finally {
			spawnSpy.mockRestore();
			breakawaySpy.mockRestore();
			clearTimeout(stepTimer);
			stepped?.undo();
			await isolated.dispose();
		}
	}, 40_000);
});
