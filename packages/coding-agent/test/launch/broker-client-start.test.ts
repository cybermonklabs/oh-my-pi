// Integration test — real timers are required (ts-no-test-timers exception): the client starts a
// broker process (the real one, or broker-stand-in.ts) and waits on its exit and its socket, and the
// broker ends itself on its own clock, none of which fake timers can drive. A stand-in's delay, or a
// FIFO that stalls the real broker's record recovery, stands for a broker that a loaded or stalled
// machine holds up before it listens.
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileLock, IpcConnection, Process } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { daemonBrokerLockPath } from "../../src/launch/broker";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint } from "../../src/launch/paths";
import { daemonProcessDomain, readLiveDaemonBrokerPid } from "../../src/launch/presence";
import {
	DAEMON_BROKER_STARTUP_TIMEOUT_ENV,
	DAEMON_PROJECT_DIR_ENV,
	DAEMON_RUNTIME_DIR_ENV,
} from "../../src/launch/protocol";
// The contract, stated here and not imported, so the file also runs on trees older than these
// limits, where its reds are read: a broker that has not listened by its bound exits with 75
// (EX_TEMPFAIL), the kernel alarm ends a wedged one 5 s after the bound, and no bound reaches 2^31 ms
// (a timer that long runs after 1 ms).
const DAEMON_BROKER_STARTUP_EXIT_CODE = 75;
const DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS = 5_000;
const TIMER_LIMIT_MS = 2 ** 31;

const STAND_IN = path.join(import.meta.dir, "broker-stand-in.ts");
/** Past the client's 10 s connect window. */
const LATE_LISTEN_MS = 12_000;
/** The shortest startup bound a client accepts: its connect window. */
const STARTUP_BOUND_MS = 10_000;
/** How late a bound may fire on a loaded machine before the test calls it missed. */
const BOUND_SLACK_MS = 3_000;
/**
 * How early a bound may seem to fire, measured from the parent's spawn: a timer can fire a little
 * early. (A broker counts from its runtime start, a few milliseconds after `Bun.spawn` returns.)
 */
const TIMER_EARLY_MS = 500;
/** FIFOs and the kernel alarm exist on Linux and macOS only. */
const POSIX = process.platform !== "win32";

interface Started {
	child: Bun.Subprocess;
	/** `performance.now()` when `Bun.spawn` returned it. */
	spawnedAt: number;
	/** `performance.now()` when it exited, observed before the client observes it. */
	exitedAt: Promise<number>;
}

function failureMessage(failure: unknown): string {
	return failure instanceof Error ? failure.message : String(failure);
}

/** Poll `condition` until it holds, failing after `ms`. */
async function until(condition: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
	const deadline = performance.now() + ms;
	while (!(await condition())) {
		if (performance.now() > deadline) throw new Error(`timed out waiting until ${what}`);
		await Bun.sleep(20);
	}
}

describe("daemon broker client starting a broker", () => {
	const cleanups: (() => Promise<void> | void)[] = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/**
	 * Where the client starts a broker, start a process of the test's: `plan(index)` gives the stand-in
	 * mode and delay of the index-th start, or `undefined` for the real broker. Returns each start.
	 */
	function onStart(plan: (index: number) => { mode: string; delayMs?: number } | undefined): Started[] {
		const spawn = Bun.spawn.bind(Bun);
		const started: Started[] = [];
		const spy = spyOn(Bun, "spawn").mockImplementation(((
			cmd: string[],
			options: { env?: Record<string, string> },
		) => {
			const stand = plan(started.length);
			const child = stand
				? spawn([process.execPath, STAND_IN], {
						...options,
						env: {
							...options.env,
							OMP_TEST_STAND_IN: stand.mode,
							OMP_TEST_STAND_IN_DELAY_MS: String(stand.delayMs ?? 0),
						},
					})
				: spawn(cmd, options);
			started.push({ child, spawnedAt: performance.now(), exitedAt: child.exited.then(() => performance.now()) });
			return child;
		}) as unknown as typeof Bun.spawn);
		cleanups.push(async () => {
			spy.mockRestore();
			for (const { child } of started) {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				await child.exited;
			}
		});
		return started;
	}

	async function scope(name: string): Promise<{ projectDir: string; runtimeDir: string }> {
		const tempDir = TempDir.createSync(`@omp-launch-start-${name}-`);
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		cleanups.push(async () => {
			// A real broker leaves after its idle grace once its clients are gone.
			const pid = await readLiveDaemonBrokerPid(runtimeDir);
			const broker = pid === undefined ? null : Process.fromPid(pid);
			if (broker && !(await broker.waitForExit({ timeoutMs: 10_000 }))) {
				await broker.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
			}
			tempDir.removeSync();
		});
		return { projectDir, runtimeDir };
	}

	/**
	 * A daemon record whose metadata is a FIFO with no writer: the real broker, recovering records
	 * after it took the scope lease and before it listens, waits on it for good (its event loop runs).
	 */
	async function stallRecovery(runtimeDir: string): Promise<string> {
		const dir = path.join(runtimeDir, "daemons", "stall");
		await fs.mkdir(dir, { recursive: true });
		const fifo = path.join(dir, "meta.json");
		const made = Bun.spawnSync(["mkfifo", fifo]);
		if (made.exitCode !== 0) throw new Error(`mkfifo ${fifo} failed: ${made.stderr.toString()}`);
		return fifo;
	}

	// A loaded machine can slow a starting broker past the connect window. The client waits for the
	// broker it started while that process lives, and starts no second one beside it.
	it("connects to a broker it started that listens only after its connect window", async () => {
		const { projectDir, runtimeDir } = await scope("late");
		const started = onStart(() => ({ mode: "late", delayMs: LATE_LISTEN_MS }));
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
		cleanups.push(() => client.close());
		const startedAt = performance.now();
		const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
		expect(result).toBe("ping");
		expect(performance.now() - startedAt, "the broker listened inside the connect window").toBeGreaterThan(10_000);
		expect(started.length, "the client started another broker beside the one still starting").toBe(1);
	}, 40_000);

	// A broker that dies before it listens: the connect fails when it exits, with its exit code and
	// what it wrote, and the client does not start it again.
	it("reports a broker it started that exits before it listens, with its exit code and output", async () => {
		const { projectDir, runtimeDir } = await scope("crash");
		const started = onStart(() => ({ mode: "crash" }));
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
		cleanups.push(() => client.close());
		const startedAt = performance.now();
		const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
		expect(result).toContain("Failed to start daemon broker");
		expect(result).toContain("exited with code 3");
		expect(result).toContain("stand-in broker: could not load its modules");
		expect(performance.now() - startedAt, "the client waited out its window after the broker died").toBeLessThan(
			10_000,
		);
		expect(started.length, "the client started the broker again after it crashed").toBe(1);
		const outputs = (await fs.readdir(runtimeDir)).filter(name => name.startsWith("broker-start."));
		expect(outputs, "the connect left its broker's output file behind").toEqual([]);
	}, 40_000);

	// Two clients of one scope start a broker each: one keeps writing to stderr, the other crashes.
	// The crash is reported with what the crashed broker wrote, and nothing the other did.
	it("reports a crash with the crashed broker's output alone while another broker writes beside it", async () => {
		const { projectDir, runtimeDir } = await scope("overlap");
		const started = onStart(index => (index === 0 ? { mode: "noisy" } : { mode: "crash", delayMs: 300 }));
		const noisyClient = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
		cleanups.push(() => noisyClient.close());
		const noisy = noisyClient.request({ op: "ping" }).then(answer => answer.op, failureMessage);
		await until(() => started.length === 1, 10_000, "the noisy broker started");
		await Bun.sleep(200);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
		cleanups.push(() => client.close());
		const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
		expect(started.length).toBe(2);
		expect(result).toContain("exited with code 3");
		expect(result).toContain("stand-in broker: could not load its modules");
		expect(result, "the report quoted another broker's output").not.toContain("noise");
		noisyClient.close();
		expect(await noisy).toBe("Daemon broker client is closed");
	}, 40_000);

	// The real broker takes the scope lease and never listens: it ends itself at its startup bound,
	// not before, and the client that started it reports that exit, with what the broker wrote.
	it.skipIf(!POSIX)(
		"reports a broker it started that never listens once that broker ends itself at its bound",
		async () => {
			const { projectDir, runtimeDir } = await scope("never");
			await stallRecovery(runtimeDir);
			const started = onStart(() => undefined);
			const client = await createDaemonBrokerClient(projectDir, {
				runtimeDir,
				idleGraceMs: 100,
				startupTimeoutMs: STARTUP_BOUND_MS,
			});
			cleanups.push(() => client.close());
			const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
			const failedAt = performance.now();
			expect(started.length).toBe(1);
			const { child, spawnedAt } = started[0]!;
			const exitedAt = await started[0]!.exitedAt;
			expect(result).toContain(
				`pid ${child.pid}, exited with code ${DAEMON_BROKER_STARTUP_EXIT_CODE} before it answered this client`,
			);
			expect(result).toContain(`did not listen within ${STARTUP_BOUND_MS / 1000}s of its start`);
			expect(exitedAt - spawnedAt, "the broker ended itself before its bound").toBeGreaterThan(
				STARTUP_BOUND_MS - TIMER_EARLY_MS,
			);
			expect(exitedAt - spawnedAt, "the broker outlived its bound").toBeLessThan(STARTUP_BOUND_MS + BOUND_SLACK_MS);
			expect(failedAt, "the client gave up before the broker it started ended").toBeGreaterThanOrEqual(exitedAt);
		},
		40_000,
	);

	// The bound does not need the client that started the broker: that client closes once the broker
	// holds the scope lease, the broker still ends itself at its bound, and the next connect starts a
	// broker of its own that serves it.
	it.skipIf(!POSIX)(
		"ends a broker that never listens at its bound after its client closed, and the next connect gets a broker",
		async () => {
			const { projectDir, runtimeDir } = await scope("orphan");
			const fifo = await stallRecovery(runtimeDir);
			const started = onStart(() => undefined);
			const starter = await createDaemonBrokerClient(projectDir, {
				runtimeDir,
				idleGraceMs: 100,
				startupTimeoutMs: STARTUP_BOUND_MS,
			});
			cleanups.push(() => starter.close());
			const starting = starter.request({ op: "ping" }).then(answer => answer.op, failureMessage);
			await until(
				async () => started.length === 1 && (await readLiveDaemonBrokerPid(runtimeDir)) === started[0]!.child.pid,
				20_000,
				"the broker it started held the scope lease",
			);
			starter.close();
			expect(await starting).toBe("Daemon broker client is closed");
			const { child, spawnedAt } = started[0]!;
			const exitedAt = await started[0]!.exitedAt;
			expect(child.exitCode).toBe(DAEMON_BROKER_STARTUP_EXIT_CODE);
			expect(exitedAt - spawnedAt, "the broker ended itself before its bound").toBeGreaterThan(
				STARTUP_BOUND_MS - TIMER_EARLY_MS,
			);
			expect(exitedAt - spawnedAt, "the broker outlived its bound").toBeLessThan(STARTUP_BOUND_MS + BOUND_SLACK_MS);
			await fs.rm(fifo);
			const next = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
			cleanups.push(() => next.close());
			expect(await next.request({ op: "ping" }).then(answer => answer.op, failureMessage)).toBe("ping");
			expect(started.length).toBe(2);
		},
		60_000,
	);

	// A broker whose event loop never runs again after it took the lease cannot run its own timer: the
	// kernel alarm armed with the bound ends it, a grace after the bound.
	it.skipIf(!POSIX)(
		"ends a broker wedged before it listens with the kernel alarm of its bound",
		async () => {
			const { projectDir, runtimeDir } = await scope("wedge");
			const started = onStart(() => ({ mode: "wedge" }));
			const client = await createDaemonBrokerClient(projectDir, {
				runtimeDir,
				idleGraceMs: 100,
				startupTimeoutMs: STARTUP_BOUND_MS,
			});
			cleanups.push(() => client.close());
			const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
			const { child, spawnedAt } = started[0]!;
			const exitedAt = await started[0]!.exitedAt;
			const alarmAt = STARTUP_BOUND_MS + DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS;
			expect(child.signalCode).toBe("SIGALRM");
			expect(result).toContain(`pid ${child.pid}, was killed by SIGALRM before it answered this client`);
			expect(exitedAt - spawnedAt, "the alarm fired before the bound and its grace").toBeGreaterThan(
				alarmAt - TIMER_EARLY_MS - 1_000,
			);
			expect(exitedAt - spawnedAt, "the alarm fired late").toBeLessThan(alarmAt + BOUND_SLACK_MS);
			expect(started.length).toBe(1);
		},
		40_000,
	);

	// The client that started a broker gets no answer from it, but another client does: the broker
	// serves. When the starter gives up on it, the broker goes on serving the other client.
	it("leaves a broker it started serving another client when it gives up on that broker", async () => {
		const { projectDir, runtimeDir } = await scope("serving");
		const started = onStart(() => undefined);
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		const starter = await createDaemonBrokerClient(projectDir, {
			runtimeDir,
			idleGraceMs: 100,
			startupTimeoutMs: STARTUP_BOUND_MS,
		});
		cleanups.push(() => starter.close());
		// Every dial of the starter after its first is held: it never reaches the broker it started.
		const connect = IpcConnection.connect.bind(IpcConnection);
		let holding = true;
		let starterDials = 0;
		const held: ((error: Error) => void)[] = [];
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			if (holding && ++starterDials > 1) {
				const { promise, reject } = Promise.withResolvers<IpcConnection>();
				held.push(reject);
				return promise;
			}
			return connect(target, options);
		});
		cleanups.push(() => dialSpy.mockRestore());
		const starting = starter.request({ op: "ping" }).then(answer => answer.op, failureMessage);
		await until(
			async () =>
				held.length > 0 &&
				started.length === 1 &&
				(await readLiveDaemonBrokerPid(runtimeDir)) === started[0]!.child.pid,
			20_000,
			"the broker the starter started held the scope lease",
		);
		holding = false;
		const other = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
		cleanups.push(() => other.close());
		expect((await other.request({ op: "ping" })).op).toBe("ping");
		// The starter's clock passes its wait for the broker it started; then its held dial fails.
		const clock = performance.now.bind(performance);
		const clockSpy = spyOn(performance, "now").mockImplementation(() => clock() + 2 * STARTUP_BOUND_MS);
		try {
			for (const reject of held) reject(new Error(`connect ${endpoint}: No such file or directory (os error 2)`));
			expect(await starting).toContain(`pid ${started[0]!.child.pid}, still runs and gave this client no answer`);
		} finally {
			clockSpy.mockRestore();
		}
		expect((await other.request({ op: "ping" })).op, "the broker stopped serving the other client").toBe("ping");
		expect(started[0]!.child.exitCode).toBeNull();
		expect(started[0]!.child.signalCode).toBeNull();
	}, 40_000);

	// A broker that listens is past its startup bound for good: the real broker, with a 10 s bound,
	// still serves after the bound and after its kernel alarm (where there is one) would have ended it.
	it("keeps a broker that listened alive past its startup bound and the bound's kernel alarm", async () => {
		const { projectDir, runtimeDir } = await scope("listened");
		const started = onStart(() => undefined);
		const client = await createDaemonBrokerClient(projectDir, {
			runtimeDir,
			idleGraceMs: 100,
			startupTimeoutMs: STARTUP_BOUND_MS,
		});
		cleanups.push(() => client.close());
		expect((await client.request({ op: "ping" })).op).toBe("ping");
		const { child, spawnedAt } = started[0]!;
		const pastAlarm = spawnedAt + STARTUP_BOUND_MS + DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS + BOUND_SLACK_MS;
		await Bun.sleep(pastAlarm - performance.now());
		expect((await client.request({ op: "ping" })).op, "the broker stopped serving past its bound").toBe("ping");
		expect(child.exitCode).toBeNull();
		expect(child.signalCode).toBeNull();
	}, 40_000);

	// The broker begins to bind before its bound and the bind returns only after it: a client reaches
	// the broker and is served in between. The bound's timer stands down at the bind, so the broker
	// does not end itself, and the alarm (where there is one) stands down once the bind returns.
	it("does not end a broker at its bound once it began to bind, though the bind returns after the bound", async () => {
		const { projectDir, runtimeDir } = await scope("slow-bind");
		const bindReturnsAt = STARTUP_BOUND_MS + 2_000;
		const started = onStart(() => ({ mode: "slow-bind", delayMs: bindReturnsAt }));
		const client = await createDaemonBrokerClient(projectDir, {
			runtimeDir,
			idleGraceMs: 100,
			startupTimeoutMs: STARTUP_BOUND_MS,
		});
		cleanups.push(() => client.close());
		expect((await client.request({ op: "ping" })).op).toBe("ping");
		const { child, spawnedAt } = started[0]!;
		expect(performance.now() - spawnedAt, "the staging served the client only after the bound").toBeLessThan(
			STARTUP_BOUND_MS - TIMER_EARLY_MS,
		);
		const pastAlarm = spawnedAt + STARTUP_BOUND_MS + DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS + BOUND_SLACK_MS;
		await Bun.sleep(pastAlarm - performance.now());
		expect((await client.request({ op: "ping" })).op, "the broker ended itself after it served").toBe("ping");
		expect(child.exitCode).toBeNull();
		expect(child.signalCode).toBeNull();
	}, 40_000);

	// A broker that finds the scope lease held ends its start without listening: its bound is cleared
	// then, so one that stays alive a while longer is not ended by the kernel alarm (where there is one).
	it("clears the bound of a broker that found the scope lease held", async () => {
		const { projectDir, runtimeDir } = await scope("loser");
		await fs.mkdir(runtimeDir, { recursive: true });
		const lease = FileLock.tryAcquire(daemonBrokerLockPath(runtimeDir));
		expect(lease.acquired).toBeTrue();
		cleanups.push(() => lease.release());
		const exitAt = STARTUP_BOUND_MS + DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS + BOUND_SLACK_MS;
		const spawnedAt = performance.now();
		const loser = Bun.spawn([process.execPath, STAND_IN], {
			env: {
				...process.env,
				[DAEMON_PROJECT_DIR_ENV]: projectDir,
				[DAEMON_RUNTIME_DIR_ENV]: runtimeDir,
				[DAEMON_BROKER_STARTUP_TIMEOUT_ENV]: String(STARTUP_BOUND_MS),
				OMP_TEST_STAND_IN: "loser",
				OMP_TEST_STAND_IN_DELAY_MS: String(exitAt),
			},
			stdout: "ignore",
			stderr: "pipe",
		});
		cleanups.push(async () => {
			if (loser.exitCode === null && loser.signalCode === null) loser.kill("SIGKILL");
			await loser.exited;
		});
		await loser.exited;
		const stderr = await new Response(loser.stderr).text();
		expect(loser.signalCode, `the alarm ended the losing broker: ${stderr}`).toBeNull();
		expect(loser.exitCode, stderr).toBe(0);
		expect(performance.now() - spawnedAt, "the losing broker left before the alarm was due").toBeGreaterThan(
			STARTUP_BOUND_MS + DAEMON_BROKER_STARTUP_KERNEL_GRACE_MS,
		);
	}, 40_000);

	// A start removes the broker output files whose connect is over: those of clients of its own pid
	// domain that no longer run, however recent, and keeps those of running clients, however old (the
	// files' times decide nothing), and every file of another domain, whose pid names nothing here.
	// Files of older builds: one with a pid and no domain gets the pid test; one with neither goes
	// once it is an hour old. A name in no such form is left alone.
	it("removes the broker output files of gone clients of its own domain, and only those", async () => {
		const { projectDir, runtimeDir } = await scope("stale");
		await fs.mkdir(runtimeDir, { recursive: true });
		const gone = Bun.spawn([process.execPath, "-e", ""]);
		await gone.exited;
		const alive = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60_000)"]);
		cleanups.push(async () => {
			alive.kill("SIGKILL");
			await alive.exited;
		});
		const domain = createHash("sha256")
			.update(await daemonProcessDomain())
			.digest("hex")
			.slice(0, 16);
		// Another domain's tag, all digits: read as a bare pid, it would name the gone client.
		const foreign = String(gone.pid).padStart(16, "0");
		const id = (n: number) => `a${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
		const rows: { name: string; kept: boolean; ageMs?: number; why: string }[] = [
			{ name: `broker-start.${domain}.${gone.pid}.${id(1)}.stderr`, kept: false, why: "a gone client's file" },
			{
				name: `broker-start.${domain}.${alive.pid}.${id(2)}.stderr`,
				kept: true,
				ageMs: 3_600_000,
				why: "a running client's old file",
			},
			{ name: `broker-start.${foreign}.${gone.pid}.${id(3)}.stderr`, kept: true, why: "another domain's file" },
			{ name: `broker-start.${gone.pid}.${id(4)}.stderr`, kept: false, why: "a gone client's file, no domain" },
			{ name: `broker-start.${alive.pid}.${id(5)}.stderr`, kept: true, why: "a running client's file, no domain" },
			{ name: `broker-start.${id(6)}.stderr`, kept: false, ageMs: 2 * 3_600_000, why: "a clientless file, 2 h old" },
			{ name: `broker-start.${id(7)}.stderr`, kept: true, why: "a recent clientless file" },
			{ name: `broker-start.${gone.pid}x.${id(8)}.stderr`, kept: true, why: "a name in no known form" },
		];
		for (const row of rows) {
			const file = path.join(runtimeDir, row.name);
			await fs.writeFile(file, "");
			if (row.ageMs) {
				const then = new Date(Date.now() - row.ageMs);
				await fs.utimes(file, then, then);
			}
		}
		onStart(() => ({ mode: "crash" }));
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
		cleanups.push(() => client.close());
		expect(await client.request({ op: "ping" }).then(answer => answer.op, failureMessage)).toContain(
			"exited with code 3",
		);
		const names = new Set(await fs.readdir(runtimeDir));
		const wrong = rows.filter(row => names.has(row.name) !== row.kept).map(row => `${row.why}: ${row.name}`);
		expect(wrong, "files kept or removed against the rule").toEqual([]);
	}, 40_000);

	// The broker this client started finds the scope lease held and exits 0 after the connect window;
	// by then the lease holder (another client's broker) listens. The client dials it once more and
	// connects, instead of failing on the window it waited past.
	it("dials the scope's broker once more when the broker it started lost the lease after the window", async () => {
		const { projectDir, runtimeDir } = await scope("final-dial");
		const exitAt = 11_000;
		let staging = false;
		const started = onStart(index => (index === 0 ? undefined : { mode: "loser", delayMs: exitAt }));
		// Another client's broker holds the scope lease and listens.
		const holder = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 60_000 });
		cleanups.push(() => holder.close());
		expect((await holder.request({ op: "ping" })).op).toBe("ping");
		// This client's dials find nothing until the broker it started has exited (Bun sets its exit
		// code before its exit settles, so before the client hears of the exit).
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		const connect = IpcConnection.connect.bind(IpcConnection);
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((target, options) =>
			staging && (started.length < 2 || started[1]!.child.exitCode === null)
				? Promise.reject(new Error(`connect ${endpoint}: No such file or directory (os error 2)`))
				: connect(target, options),
		);
		cleanups.push(() => dialSpy.mockRestore());
		staging = true;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
		cleanups.push(() => client.close());
		const result = client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
		await until(() => started.length === 2, 10_000, "the client started its broker");
		const loser = started[1]!;
		expect(await result).toBe("ping");
		expect(loser.child.exitCode, "the staging's broker did not lose the lease").toBe(0);
		expect((await loser.exitedAt) - loser.spawnedAt, "the staging's broker exited inside the window").toBeGreaterThan(
			10_000,
		);
		expect(started.length).toBe(2);
	}, 40_000);

	// A broker must not end itself while a client may still wait for it inside its connect window,
	// nor can a bound be infinite (the broker would fall back to its default while the client waits
	// for good) or reach 2^31 ms (the broker's timer would run after 1 ms).
	it("refuses a startup bound shorter than the connect window, infinite, or past a timer's limit", async () => {
		const { projectDir, runtimeDir } = await scope("short-bound");
		for (const startupTimeoutMs of [STARTUP_BOUND_MS - 1, Number.POSITIVE_INFINITY, TIMER_LIMIT_MS]) {
			const created = createDaemonBrokerClient(projectDir, { runtimeDir, startupTimeoutMs });
			await expect(created, `startupTimeoutMs ${startupTimeoutMs}`).rejects.toThrow(
				"at least the 10000 ms connect window",
			);
		}
	});
});
