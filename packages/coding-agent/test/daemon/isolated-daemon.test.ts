import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { FileLock, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import * as daemonClients from "../../src/daemon/client";
import { daemonLockPath } from "../../src/daemon/paths";
import {
	DAEMON_DIR_ENV,
	DAEMON_IDLE_EXIT_GRACE_ENV,
	DAEMON_WORKER_ARG,
	type DaemonClient,
	type DaemonOp,
	type DaemonResult,
} from "../../src/daemon/protocol";
import { resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import * as workerClients from "../../src/subprocess/worker-client";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { withEnv } from "../helpers/Ucodingagen4";

// A losing candidate exits after one lock attempt, so it must stay stopped until shutdown frees the lock.
it.skipIf(process.platform !== "linux")(
	"dispose leaves no daemon serving its dir, not even a candidate that was still starting",
	async () => {
		const daemon = await IsolatedDaemon.create();
		try {
			const lockPath = daemonLockPath();
			expect(lockPath).toBe(`${daemon.dir}.lock`);
			const { cmd, cwd } = resolveWorkerSpawnCmd(DAEMON_WORKER_ARG);
			const options = {
				cwd: cwd ?? daemon.dir,
				env: { ...process.env, [DAEMON_IDLE_EXIT_GRACE_ENV]: "60000" },
				stdin: "ignore" as const,
				stdout: "ignore" as const,
				stderr: "ignore" as const,
			};
			const original = Bun.spawn(cmd, options);
			daemon.track(original.pid);
			const probeDaemon = daemonClients.probeDaemon;
			const first = await waitFor(() => probeDaemon(), "the original daemon to serve");
			try {
				expect(first.welcome.daemon.pid).toBe(original.pid);
				expect(FileLock.isHeld(lockPath)).toBe(true);
			} finally {
				first.close();
			}
			const candidate = Bun.spawn(
				[cmd[0], "--preload", path.join(import.meta.dir, "../fixtures/daemon-candidate-gate.ts"), ...cmd.slice(1)],
				// gVisor hangs up a whole process group that holds a stopped member when another member exits, the test
				// runner included, so the stopped candidate gets a session of its own.
				{ ...options, detached: true },
			);
			let successor: DaemonClient | undefined;
			try {
				await waitFor(
					async () => /^State:\s+T/m.test(await fs.readFile(`/proc/${candidate.pid}/status`, "utf8")),
					"the candidate to stop before startup",
				);
				expect(candidate.exitCode).toBeNull();
				expect(FileLock.isHeld(lockPath)).toBe(true);
				let handoff: Promise<unknown> | undefined;
				using _probe = spyOn(daemonClients, "probeDaemon").mockImplementationOnce(async () => {
					const probe = await probeDaemon();
					if (!probe) throw new Error("The original daemon stopped before the shutdown probe");
					expect(probe.welcome.daemon.pid).toBe(original.pid);
					const request = probe.request.bind(probe);
					const requestGate = spyOn(probe, "request");
					requestGate.mockImplementationOnce(
						<O extends DaemonOp>(operation: O, signal?: AbortSignal): Promise<DaemonResult<O["op"]>> => {
							requestGate.mockRestore();
							// dispose() swallows a failed shutdown request; the case rethrows this promise's error below.
							const handled = (async () => {
								expect(operation.op).toBe("shutdown");
								const result = await request(operation, signal);
								await waitFor(() => !FileLock.isHeld(lockPath), "shutdown to release the fixture lock");
								expect(candidate.exitCode).toBeNull();
								candidate.kill("SIGCONT");
								// Do not let dispose advance to its process sweep until this real worker owns the same lock.
								successor = await waitFor(() => probeDaemon(), "the candidate to serve the fixture dir");
								expect(successor.welcome.daemon.pid).toBe(candidate.pid);
								expect(FileLock.isHeld(lockPath)).toBe(true);
								return result;
							})();
							handoff = handled;
							return handled;
						},
					);
					return probe;
				});
				await daemon.dispose();
				expect(handoff).toBeDefined();
				await handoff;
				// dispose() saw the candidate exit, but kill(pid, 0) still finds a child this process has not reaped: wait
				// for the reap, bounded only so a candidate that dispose missed fails the case.
				const exited = await Promise.race([candidate.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
				expect(exited).toBe(true);
				expect(isAlive(candidate.pid)).toBe(false);
			} finally {
				successor?.close();
				candidate.kill("SIGKILL");
				await candidate.exited;
			}
		} finally {
			await daemon.dispose();
		}
	},
	// Longer than every wait above at its limit, so that a wait which runs out fails the case by its name. That is
	// 122 s: 20 s for each of four waits, 10 s more for each of the two whose last probe can hang on its hello, 10 s for
	// dispose()'s own probe and shutdown request, 3 s for its kills, 5 s for the reap and 3 s for the second dispose().
	130_000,
);

// A daemon whose runtime dir is removed gives it up within a second, so the case above also passes without the
// process sweep. A candidate still stopped when dispose removes the dir recreates it once resumed, unless swept.
async function stoppedCandidateIsDisposed(): Promise<void> {
	const daemon = await IsolatedDaemon.create();
	let candidate: Bun.Subprocess | undefined;
	let successor: DaemonClient | undefined;
	try {
		const { cmd, cwd } = resolveWorkerSpawnCmd(DAEMON_WORKER_ARG);
		candidate = Bun.spawn(
			[cmd[0], "--preload", path.join(import.meta.dir, "../fixtures/daemon-candidate-gate.ts"), ...cmd.slice(1)],
			{
				cwd: cwd ?? daemon.dir,
				env: { ...process.env, [DAEMON_IDLE_EXIT_GRACE_ENV]: "3000" },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				detached: true,
			},
		);
		const child = candidate;
		await waitFor(
			async () => /^State:\s+T/m.test(await fs.readFile(`/proc/${child.pid}/status`, "utf8")),
			"the candidate to stop before startup",
		);
		expect(candidate.exitCode).toBeNull();
		await daemon.dispose();
		let exited = false;
		const exit = candidate.exited.then(() => {
			exited = true;
			return true;
		});
		candidate.kill("SIGCONT");
		await withEnv({ [DAEMON_DIR_ENV]: daemon.dir }, async () => {
			await waitFor(
				async () => {
					if (exited) return true;
					successor = await daemonClients.probeDaemon();
					if (!successor) return false;
					expect(successor.welcome.daemon.pid).toBe(child.pid);
					return true;
				},
				"the swept candidate to exit or the missed candidate to serve",
				5_000,
			);
			// A live control connection prevents idle exit from hiding a missed candidate. The real worker's
			// exit needs platform time; this bound exceeds its 1 s scope-watch tick plus its 3 s idle grace.
			const dead = await Promise.race([exit, Bun.sleep(6_000).then(() => false)]);
			expect(dead).toBe(true);
			expect(isAlive(child.pid)).toBe(false);
		});
	} finally {
		successor?.close();
		if (candidate) {
			candidate.kill("SIGKILL");
			await candidate.exited;
		}
		await daemon.dispose();
	}
}

it.skipIf(process.platform !== "linux")(
	"dispose kills a candidate still stopped when its runtime dir is removed",
	stoppedCandidateIsDisposed,
	// Longer than its waits together, 58 s: 20 s for the stop, 13 s for dispose(), 15 s for the exit or a last probe that
	// hangs on its hello, 6 s for the exit race and 3 s for the second dispose().
	60_000,
);

for (const setup of ["resolveWorkerSpawnCmd", "Bun.spawn"] as const) {
	it.skipIf(process.platform !== "linux")(
		`stopped-candidate setup restores its environment and removes its dir when ${setup} throws`,
		async () => {
			const previousDir = process.env[DAEMON_DIR_ENV];
			const create = IsolatedDaemon.create.bind(IsolatedDaemon);
			let daemon: IsolatedDaemon | undefined;
			using _create = spyOn(IsolatedDaemon, "create").mockImplementation(async () => {
				daemon = await create();
				return daemon;
			});
			const error = new Error("candidate setup failed");
			using _setup =
				setup === "resolveWorkerSpawnCmd"
					? spyOn(workerClients, "resolveWorkerSpawnCmd").mockImplementation(() => {
							throw error;
						})
					: spyOn(Bun, "spawn").mockImplementation(() => {
							throw error;
						});
			try {
				const failure: unknown = await stoppedCandidateIsDisposed().catch(cause => cause);
				expect(failure).toBe(error);
				expect(process.env[DAEMON_DIR_ENV]).toBe(previousDir);
				if (!daemon) throw new Error("candidate setup did not create its harness");
				expect(await fs.stat(daemon.dir).catch(() => undefined)).toBeUndefined();
			} finally {
				await daemon?.dispose();
			}
		},
		30_000,
	);
}
for (const retrack of ["repeated tracking", "shutdown probe"] as const) {
	it.skipIf(process.platform !== "linux")(
		`dispose never kills a replacement through ${retrack} or revisits retired identities`,
		async () => {
			const daemon = await IsolatedDaemon.create();
			let old: Bun.Subprocess | undefined;
			let replacement: Bun.Subprocess | undefined;
			try {
				old = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
					stdio: ["ignore", "ignore", "ignore"],
				});
				replacement = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
					stdio: ["ignore", "ignore", "ignore"],
				});
				if (retrack === "shutdown probe") await daemon.client();
				const oldPid = old.pid;
				const replacementPid = replacement.pid;
				const fromPid = Process.fromPid.bind(Process);
				let tracked: Process | null = null;
				let recycled = false;
				using _pin = spyOn(Process, "fromPid").mockImplementation(pid => {
					if (pid !== oldPid) return fromPid(pid);
					if (recycled) return fromPid(replacementPid);
					tracked = fromPid(pid);
					return tracked;
				});
				daemon.track(oldPid, process.pid);
				old.kill("SIGKILL");
				await old.exited;
				recycled = true;
				if (retrack === "repeated tracking") daemon.track(oldPid);
				const probeDaemon = daemonClients.probeDaemon;
				let probed = false;
				using _probe = spyOn(daemonClients, "probeDaemon").mockImplementationOnce(async () => {
					const probe = await probeDaemon();
					if (retrack === "shutdown probe") {
						if (!probe) throw new Error("The shutdown probe did not reach the real daemon");
						probed = true;
						probe.welcome.daemon.pid = oldPid;
					}
					return probe;
				});
				const kill = process.kill.bind(process);
				let numericSignals = 0;
				using _kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
					if (pid === oldPid) {
						numericSignals++;
						return kill(replacementPid, signal);
					}
					return kill(pid, signal);
				});
				const signal = Process.prototype.signal;
				let trackedSignals = 0;
				let signaledReplacement = false;
				using _signal = spyOn(Process.prototype, "signal").mockImplementation(function (this: Process, value) {
					if (this === tracked) trackedSignals++;
					const delivered = signal.call(this, value);
					if (this.pid === replacementPid && delivered) signaledReplacement = true;
					return delivered;
				});
				await daemon.dispose();
				if (signaledReplacement) await replacement.exited;
				const firstSignals = trackedSignals;
				expect(fromPid(replacementPid)?.status()).toBe(ProcessStatus.Running);
				expect(firstSignals).toBeGreaterThan(0);
				expect(probed).toBe(retrack === "shutdown probe");
				await daemon.dispose();
				expect(fromPid(replacementPid)?.status()).toBe(ProcessStatus.Running);
				expect(numericSignals).toBe(0);
				expect(trackedSignals).toBe(firstSignals);
			} finally {
				old?.kill("SIGKILL");
				replacement?.kill("SIGKILL");
				await old?.exited;
				await replacement?.exited;
				await daemon.dispose();
			}
		},
		30_000,
	);
}

for (const phase of ["environment read", "signal"] as const) {
	it.skipIf(process.platform !== "linux")(
		`dispose preserves a discovered process identity through ${phase}, without a numeric fallback`,
		async () => {
			const daemon = await IsolatedDaemon.create();
			let old: Bun.Subprocess | undefined;
			let replacement: Bun.Subprocess | undefined;
			try {
				old = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)", DAEMON_WORKER_ARG], {
					env: { ...process.env },
					stdio: ["ignore", "ignore", "ignore"],
				});
				replacement = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
					stdio: ["ignore", "ignore", "ignore"],
				});
				const oldChild = old;
				const oldPid = old.pid;
				const replacementPid = replacement.pid;
				const fromPid = Process.fromPid.bind(Process);
				let owner: Process | null = null;
				let recycled = false;
				let lookups = 0;
				using _pin = spyOn(Process, "fromPid").mockImplementation(pid => {
					if (pid !== oldPid) return fromPid(pid);
					lookups++;
					if (recycled) return fromPid(replacementPid);
					owner = fromPid(pid);
					return owner;
				});
				const recycle = (): void => {
					oldChild.kill("SIGKILL");
					recycled = true;
				};
				// This process started the candidate, so dispose would find it as a descendant too. Hidden there, only
				// the process list finds it, as it finds a daemon some other client started.
				const children = Process.prototype.children;
				using _children = spyOn(Process.prototype, "children").mockImplementation(function (this: Process) {
					return children.call(this).filter(child => child.pid !== oldPid);
				});
				const list = natives.listProcessesWithEnvPrefix;
				using _list = spyOn(natives, "listProcessesWithEnvPrefix").mockImplementation((name, prefix) => {
					const listed = list(name, prefix);
					if (phase === "environment read" && listed.some(entry => entry.pid === oldPid)) recycle();
					return listed;
				});
				const args = Process.prototype.args;
				using _args = spyOn(Process.prototype, "args").mockImplementation(function (this: Process) {
					const read = args.call(this);
					// The last check of a listed process before its signal.
					if (phase === "signal" && this === owner) recycle();
					return read;
				});
				const signal = Process.prototype.signal;
				let pinnedSignals = 0;
				using _signal = spyOn(Process.prototype, "signal").mockImplementation(function (this: Process, value) {
					if (this === owner) pinnedSignals++;
					return signal.call(this, value);
				});
				const kill = process.kill.bind(process);
				let numericSignals = 0;
				using _kill = spyOn(process, "kill").mockImplementation((pid, value) => {
					if (pid === oldPid) {
						numericSignals++;
						return kill(replacementPid, value);
					}
					return kill(pid, value);
				});
				await daemon.dispose();
				await old.exited;
				await daemon.dispose();
				expect(recycled).toBe(true);
				expect(fromPid(replacementPid)?.status()).toBe(ProcessStatus.Running);
				expect(numericSignals).toBe(0);
				expect(lookups).toBe(1);
				expect(pinnedSignals).toBe(phase === "signal" ? 1 : 0);
			} finally {
				old?.kill("SIGKILL");
				replacement?.kill("SIGKILL");
				await old?.exited;
				await replacement?.exited;
				await daemon.dispose();
			}
		},
		30_000,
	);
}
