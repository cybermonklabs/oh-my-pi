// Integration tests on isolated daemon endpoints (see test/fixtures/daemon-harness.ts).
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
<<<<<<< HEAD
import { IpcConnection, IpcServer, Process } from "@oh-my-pi/pi-natives";
||||||| 571236a1085b
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
=======
import { FileLock, IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
>>>>>>> 899836acd5f0
import { procmgr, withTimeout } from "@oh-my-pi/pi-utils";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { SESSION_LEASES_CAPABILITY } from "../../src/session/move-control";
import { sessionDirForCwd } from "../../src/session/session-paths";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient, isolateDaemonForSmokeTest, probeDaemon } from "../../src/daemon/client";
import {
	daemonDbPath,
	daemonDir,
	daemonEndpoint,
	daemonLaunchClaimPath,
	daemonLockPath,
	daemonStartFailurePath,
	daemonTokenPath,
} from "../../src/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	DAEMON_WORKER_ARG,
	type DaemonCompletionEvent,
	type DaemonEvent,
	type DaemonOp,
	type DaemonRequest,
	type DaemonResults,
	GLOBAL_SCOPE,
	DAEMON_RESUME_LEASE_GRACE_MS,
	type ProcSpec,
	type UnitSnapshot,
} from "../../src/daemon/protocol";
import { daemonLockHeld, IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { UnitLease } from "../../src/tools/browser/unit-lease";

setDefaultTimeout(60_000);

const SHELL = process.platform === "win32" ? procmgr.resolveWindowsShell() : "/bin/sh";
const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
/** Well under the client's 10s start timeout: a backed-off start must not wait it out. */
const START_REJECT_BOUND_MS = 3_000;

let harness: IsolatedDaemon;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	// A failed timer test must not freeze native daemon cleanup or leak its clock into the next test.
	vi.useRealTimers();
	try {
		await harness.dispose();
	} finally {
		vi.restoreAllMocks();
	}
}, IsolatedDaemon.DISPOSE_TIMEOUT_MS);

/** Read per call: the harness points `OMP_DAEMON_DIR` at its own dir. */
function parentEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name in process.env) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return env;
}

function shProc(script: string): ProcSpec {
	return { application: SHELL, args: ["-c", script], env: parentEnv(), cwd: harness.dir, pty: false };
}

/** Collects a child's stdout and resolves lines as they arrive. */
function lineReader(stream: ReadableStream<Uint8Array>): (what: string) => Promise<string> {
	const lines: string[] = [];
	const decoder = new TextDecoder();
	let buffer = "";
	void (async () => {
		for await (const chunk of stream) {
			const parts = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
			buffer = parts.pop() ?? "";
			lines.push(...parts);
		}
	})().catch(() => {
		// The child was killed mid-read; the next read times out naming what was missing.
	});
	return what => waitFor(() => lines.shift(), what, 30_000);
}

/**
 * An in-process stand-in daemon on the harness endpoint: it welcomes with an older build and answers
 * each `upgrade` with the next scripted reply. After a `reexec: true` it drops the connection and
 * welcomes later clients with this process's own build. It can also drop the old link after welcome.
 */
async function scriptedDaemon(
	replies: Array<DaemonResults["upgrade"]>,
	{
		handoverOnWelcome = false,
<<<<<<< HEAD
		caps = {},
		successorCaps = caps,
	}: {
		handoverOnWelcome?: boolean;
		caps?: Record<string, number>;
		successorCaps?: Record<string, number>;
||||||| 571236a1085b
async function scriptedDaemon(replies: Array<DaemonResults["upgrade"]>, { handoverOnWelcome = false } = {}) {
=======
		respond,
	}: {
		handoverOnWelcome?: boolean;
		respond?: (request: DaemonRequest, connection: IpcConnection) => void;
>>>>>>> 899836acd5f0
	} = {},
) {
	let build = "0.0.1+1";
	let upgrades = 0;
	const waiters: Array<{ count: number; resolve: () => void }> = [];
	const connections = new Set<IpcConnection>();
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		connections.add(connection);
		let welcomed = false;
		connection.start(
			line => {
				if (!welcomed) {
					welcomed = true;
					connection.send(
						JSON.stringify({
							v: DAEMON_PROTOCOL_VERSION,
							daemon: { pid: process.pid, build, startedAt: 1 },
							caps,
						}),
					);
					if (handoverOnWelcome) {
						handoverOnWelcome = false;
						build = daemonBuildId();
						caps = successorCaps;
						connection.end();
					}
					return;
				}
				const request = JSON.parse(line) as DaemonRequest;
				if (request.op !== "upgrade") {
					if (respond) respond(request, connection);
					else connection.send(JSON.stringify({ id: request.id, ok: true, result: { pid: process.pid, build } }));
					return;
				}
				upgrades++;
				const reply = replies.shift() ?? { reexec: false, reason: "not-newer" };
				connection.send(JSON.stringify({ id: request.id, ok: true, result: reply }));
				for (const waiter of waiters.filter(w => w.count <= upgrades)) {
					waiters.splice(waiters.indexOf(waiter), 1);
					waiter.resolve();
				}
				if (reply.reexec) {
					build = daemonBuildId();
					caps = successorCaps;
					connection.end();
				}
			},
			() => connections.delete(connection),
		);
	});
	return {
		get upgrades() {
			return upgrades;
		},
		/** Resolves once `count` upgrade requests arrived in total. */
		upgraded(count: number): Promise<void> {
			if (upgrades >= count) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ count, resolve });
			return promise;
		},
		async close() {
			for (const connection of connections) connection.destroy();
			await server.close();
		},
	};
}

it("a daemon declining a lease handoff does not block saving a session or moving its journal", async () => {
	const old = await scriptedDaemon([{ reexec: false, reason: "busy" }]);
	try {
		const root = await fs.realpath(harness.dir);
		const source = path.join(root, "before");
		const destination = path.join(root, "after");
		await fs.mkdir(source);
		const env = { ...parentEnv(), PI_CODING_AGENT_DIR: path.join(harness.dir, "profile") };
		const writer = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
			const manager = SessionManager.create(process.argv[1]);
			manager.appendCustomEntry("saved-on-old-daemon", { value: 42 });
			await manager.ensureOnDisk();
			await manager.close();
			process.stdout.write(manager.getSessionId());
		`,
				source,
			],
			{ env, stdout: "pipe", stderr: "pipe" },
		);
		const [code, id, errors] = await Promise.all([
			writer.exited,
			new Response(writer.stdout).text(),
			new Response(writer.stderr).text(),
		]);
		expect(code, errors).toBe(0);
		const writerAttempts = old.upgrades;
		expect(writerAttempts).toBeGreaterThan(0);
		const mover = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "../../src/cli.ts"), "mv", source, destination],
			{
				env,
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [moved, stdout, stderr] = await Promise.all([
			mover.exited,
			new Response(mover.stdout).text(),
			new Response(mover.stderr).text(),
		]);
		expect(moved, stderr).toBe(0);
		expect(stdout.trim()).toBe(destination);
		const bucket = sessionDirForCwd(destination, getSessionsDir(env.PI_CODING_AGENT_DIR));
		const file = (await fs.readdir(bucket)).find(name => name.endsWith(`_${id}.jsonl`));
		if (!file) throw new Error(`Moved journal missing for ${id}`);
		expect(await Bun.file(path.join(bucket, file)).text()).toContain("saved-on-old-daemon");
		expect(old.upgrades).toBeGreaterThan(writerAttempts);
	} finally {
		await old.close();
	}
});

it("a lease capability probe uses the successor when an older daemon accepts the handoff", async () => {
	const capability = SESSION_LEASES_CAPABILITY;
	const old = await scriptedDaemon([{ reexec: true }], { successorCaps: { [capability.kind]: capability.version } });
	try {
		const client = await probeDaemon({ strict: true, capability });
		if (!client) throw new Error("Handoff did not yield a lease-capable connection");
		try {
			expect(await client.request({ op: "ping" })).toEqual({ pid: process.pid, build: daemonBuildId() });
			expect(old.upgrades).toBe(1);
		} finally {
			client.close();
		}
	} finally {
		await old.close();
	}
});

it("an older daemon that already supports leases is not replaced for a lease probe", async () => {
	const capability = SESSION_LEASES_CAPABILITY;
	const daemon = await scriptedDaemon([], { caps: { [capability.kind]: capability.version } });
	try {
		const client = await probeDaemon({ strict: true, capability });
		if (!client) throw new Error("Compatible daemon not returned");
		try {
			expect(await client.request({ op: "ping" })).toEqual({ pid: process.pid, build: "0.0.1+1" });
			expect(daemon.upgrades).toBe(0);
		} finally {
			client.close();
		}
	} finally {
		await daemon.close();
	}
});

describe("daemon client upgrade deferral", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("asks a busy daemon again until it upgrades, then talks to the successor", async () => {
		const daemon = await scriptedDaemon([
			// A daemon from before refusal reasons: busy is its only refusal to an older-daemon upgrade.
			{ reexec: false },
			{ reexec: false, reason: "busy" },
			{ reexec: true },
		]);
		vi.useFakeTimers();
		try {
			const connected = await daemonClient();
			expect(daemon.upgrades).toBe(1);
			vi.advanceTimersByTime(5_000);
			await daemon.upgraded(2);
			// Replies arrive in order: once the ping is answered, the client has handled the second refusal.
			await connected.request({ op: "ping" });
			// Backoff: the second refusal doubles the wait.
			vi.advanceTimersByTime(9_999);
			await connected.request({ op: "ping" });
			expect(daemon.upgrades).toBe(2);
			// The accepting daemon drops the link; a reconnect sink makes the client dial the successor.
			const reconnected = Promise.withResolvers<void>();
			const offReconnect = connected.onReconnect(() => reconnected.resolve());
			vi.advanceTimersByTime(1);
			vi.useRealTimers();
			await daemon.upgraded(3);
			await reconnected.promise;
			offReconnect();
			expect(await connected.request({ op: "ping" })).toEqual({ pid: process.pid, build: daemonBuildId() });
			expect(connected.welcome.daemon.build).toBe(daemonBuildId());
			expect(daemon.upgrades).toBe(3);
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});

	it("does not ask again after a not-newer or no-exe refusal", async () => {
		for (const reply of [
			{ reexec: false, reason: "not-newer" },
			{ reexec: false, reason: "no-exe" },
		] as const) {
			const daemon = await scriptedDaemon([reply]);
			vi.useFakeTimers();
			try {
				const connected = await daemonClient();
				vi.advanceTimersByTime(10 * 60_000);
				// The round trip flushes any retry the timers would have sent first.
				await connected.request({ op: "ping" });
				expect(daemon.upgrades).toBe(1);
			} finally {
				vi.useRealTimers();
				await closeDaemonClient();
				await daemon.close();
			}
		}
	});
});

describe("daemon client", () => {
	it("times out an open and returns its late lease without dropping the live daemon connection", async () => {
		const daemon = await harness.client();
		const key = "timeout-open";
		const daemonPid = daemon.welcome.daemon.pid;
		let reconnects = 0;
		const offReconnect = daemon.onReconnect(() => {
			reconnects++;
		});
		const deadline = Promise.withResolvers<() => void>();
		const schedule = globalThis.setTimeout;
		// Keep native IPC and waitFor's sleeps on real time; expire only this open's request deadline.
		const clock = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			const timer = schedule(callback, delay, ...args);
			if (delay === 90_000)
				deadline.resolve(() => {
					clearTimeout(timer);
					callback(...args);
				});
			return timer;
		}) as typeof setTimeout);
		try {
			const opening = daemon
				.open({
					kind: "proc",
					scope: GLOBAL_SCOPE,
					key,
					proc: { ...shProc("read line; echo READY; exec sleep 60"), ready: { log: "^READY", timeoutMs: 60_000 } },
					policy: { idleMs: 0 },
				})
				.catch((error: unknown) => error);
			const expire = await deadline.promise;
			clock.mockRestore();
			const started = await waitFor(async () => {
				const { units } = await daemon.request({ op: "list" });
				return units.find(unit => unit.key === key && unit.pids.length > 0);
			}, "timed-out open's real process");
			harness.track(...started.pids);
			expire();
			expect(((await opening) as Error).message).toContain("timed out");
			await daemon.request({ op: "send", unit: started.id, data: "go\n" });
			await waitFor(
				async () => (await daemon.request({ op: "describe", unit: started.id })).unit.state === "exited",
				"late lease release",
			);
			expect(await daemon.request({ op: "ping" })).toMatchObject({ pid: daemonPid });
			expect(reconnects).toBe(0);
		} finally {
			clock.mockRestore();
			offReconnect();
		}
	});

	it("replays repeatedly failing completions on the live connection without dropping its active leases", async () => {
		// Replay and child exit cross a real daemon socket; fake timers in this process cannot drive that boundary.
		const daemon = await harness.client();
		const request = (key: string) => ({
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key,
			proc: shProc("exec sleep 60"),
			policy: { idleMs: 0 },
		});
		const first = await daemon.open(request("replay-held-a"));
		const second = await daemon.open(request("replay-held-b"));
		harness.track(...first.unit.pids, ...second.unit.pids);
		const ids: string[] = [];
		const times: number[] = [];
		let reconnects = 0;
		const offReconnect = daemon.onReconnect(() => {
			reconnects++;
		});
		const offCompletion = daemon.onCompletion("repeated-failure", event => {
			ids.push(event.completionId);
			times.push(performance.now());
			if (ids.length < 3) throw new Error("consumer not ready");
		});
		try {
			await daemon.request({ op: "ping" });
			await daemon.open({
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: "replay-completion",
				owner: "repeated-failure",
				proc: shProc("exit 3"),
			});
			await waitFor(() => ids.length >= 3, "third completion delivery");
			expect(new Set(ids).size).toBe(1);
			expect(times[1] - times[0]).toBeGreaterThanOrEqual(1_900);
			expect(times[2] - times[1]).toBeGreaterThanOrEqual(1_900);
			expect(reconnects).toBe(0);
			for (const opened of [first, second]) {
				expect((await daemon.request({ op: "describe", unit: opened.unit.id })).unit).toMatchObject({
					leases: 1,
					pids: opened.unit.pids,
					state: "running",
				});
				await daemon.release(opened.lease!);
				expect(
					await daemon.request({ op: "wait", unit: opened.unit.id, for: "exit", timeoutMs: 5_000 }),
				).toMatchObject({ matched: true });
			}
		} finally {
			offCompletion();
			offReconnect();
		}
	});

	it("retakes two active browser leases after only the client socket is lost, beyond the live daemon's grace", async () => {
		const connect = IpcConnection.connect.bind(IpcConnection);
		let socket: IpcConnection | undefined;
		const capture = vi.spyOn(IpcConnection, "connect").mockImplementation(async (endpoint, options) => {
			const connection = await connect(endpoint, options);
			if (endpoint === daemonEndpoint()) socket = connection;
			return connection;
		});
		const daemon = await harness.client().finally(() => capture.mockRestore());
		if (!socket) throw new Error("No live daemon socket captured");
		const daemonPid = daemon.welcome.daemon.pid;
		const requests = ["retake-a", "retake-b"].map(key => ({
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key,
			proc: shProc("exec sleep 60"),
			policy: { idleMs: 0 },
		}));
		const leases: UnitLease[] = [];
		const observer = await probeDaemon();
		if (!observer) throw new Error("The running daemon did not answer");
		try {
			for (const request of requests) {
				const opened = await daemon.open(request);
				harness.track(...opened.unit.pids);
				leases.push(new UnitLease(daemon, request, opened));
			}
			const reconnected = Promise.withResolvers<void>();
			const off = daemon.onReconnect(reconnected.resolve);
			socket.destroy();
			await reconnected.promise;
			off();
			await waitFor(async () => {
				const { units } = await observer.request({ op: "list" });
				return leases.every(lease => units.find(unit => unit.id === lease.unit.id)?.leases === 1);
			}, "both leases retaken");
			// The grace timer runs in the daemon child, so this negative liveness check must wait on its real clock.
			const held = await observer.request({
				op: "wait",
				unit: leases[0].unit.id,
				for: "exit",
				timeoutMs: DAEMON_RESUME_LEASE_GRACE_MS + 300,
			});
			expect(held.matched).toBe(false);
			expect(daemon.welcome.daemon.pid).toBe(daemonPid);
			for (const lease of leases) {
				expect((await observer.request({ op: "describe", unit: lease.unit.id })).unit).toMatchObject({
					pids: lease.unit.pids,
					leases: 1,
				});
				await lease.release();
				expect(
					await observer.request({ op: "wait", unit: lease.unit.id, for: "exit", timeoutMs: 5_000 }),
				).toMatchObject({ matched: true });
			}
		} finally {
			for (const lease of leases) await lease.release();
			observer.close();
		}
	});

	it.each(["reconnect", "completion", "notify", "unit"] as const)(
		"cancels the last %s subscriber's pending reconnect, then starts one for a later lease subscriber",
		async kind => {
			const connections = new Set<IpcConnection>();
			const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
				connections.add(connection);
				let hello = false;
				connection.start(
					line => {
						if (!hello) {
							hello = true;
							connection.send(
								JSON.stringify({
									v: 1,
									daemon: { pid: process.pid, build: daemonBuildId(), startedAt: 0 },
									caps: {},
								}),
							);
						} else {
							const request = JSON.parse(line) as DaemonRequest;
							connection.send(JSON.stringify({ id: request.id, ok: true, result: {} }));
						}
					},
					() => {
						connections.delete(connection);
					},
				);
			});
			const closed = Promise.withResolvers<void>();
			const start = IpcConnection.prototype.start;
			const observe = vi.spyOn(IpcConnection.prototype, "start").mockImplementation(function (
				this: IpcConnection,
				onLine,
				onClose,
			) {
				const clientSocket = !connections.has(this);
				start.call(this, onLine, reason => {
					onClose(reason);
					if (clientSocket) closed.resolve();
				});
			});
			const deadlines: Array<{ timer: NodeJS.Timeout; expire(): void }> = [];
			const schedule = globalThis.setTimeout;
			// Control only this client's reconnect deadlines; native IPC and hook cleanup keep real timers.
			const clock = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
				callback: (...args: unknown[]) => void,
				delay?: number,
				...args: unknown[]
			) => {
				const controlled = delay === 50 || delay === 100;
				const timer = schedule(callback, controlled ? 60_000 : delay, ...args);
				if (controlled)
					deadlines.push({
						timer,
						expire() {
							clearTimeout(timer);
							callback(...args);
						},
					});
				return timer;
			}) as typeof setTimeout);
			const cleared = vi.spyOn(globalThis, "clearTimeout");
			try {
				const connected = await daemonClient().finally(() => observe.mockRestore());
				const unsubscribe =
					kind === "reconnect"
						? connected.onReconnect(() => {})
						: kind === "completion"
							? connected.onCompletion("cancel", () => {})
							: kind === "notify"
								? connected.onNotify("cancel", () => {})
								: connected.onUnit(() => {});
				await connected.request({ op: "ping" });
				for (const connection of connections) connection.destroy();
				await closed.promise;
				expect(deadlines).toHaveLength(1);
				unsubscribe();
				expect(cleared).toHaveBeenCalledWith(deadlines[0].timer);
				const dial = vi.spyOn(IpcConnection, "connect");
				try {
					deadlines[0].expire();
					await Promise.resolve();
					expect(dial).not.toHaveBeenCalled();
					const reconnected = Promise.withResolvers<void>();
					const off = connected.onReconnect(reconnected.resolve);
					expect(deadlines).toHaveLength(2);
					deadlines[1].expire();
					await reconnected.promise;
					off();
					expect(dial).toHaveBeenCalled();
				} finally {
					dial.mockRestore();
				}
			} finally {
				clock.mockRestore();
				cleared.mockRestore();
				for (const deadline of deadlines) clearTimeout(deadline.timer);
				observe.mockRestore();
				await closeDaemonClient();
				for (const connection of connections) connection.destroy();
				await server.close();
			}
		},
	);

	it("removes an isolated test daemon's sidecar with its private temporary root", async () => {
		const runtimeDir = harness.dir;
		const lockPath = daemonLockPath();
		const lock = FileLock.tryAcquire(lockPath);
		try {
			expect(lock.acquired).toBe(true);
			expect(await Bun.file(lockPath).exists()).toBe(process.platform !== "win32");
		} finally {
			lock.release();
		}
		await harness.dispose();
		expect(await Bun.file(lockPath).exists()).toBe(false);
		await expect(fs.stat(runtimeDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("removes a smoke-test daemon's sidecar with its private temporary root", async () => {
		const cleanup = await isolateDaemonForSmokeTest();
		const runtimeDir = daemonDir();
		const lockPath = daemonLockPath();
		try {
			const lock = FileLock.tryAcquire(lockPath);
			try {
				expect(lock.acquired).toBe(true);
				expect(await Bun.file(lockPath).exists()).toBe(process.platform !== "win32");
			} finally {
				lock.release();
			}
		} finally {
			await cleanup();
		}
		expect(await Bun.file(lockPath).exists()).toBe(false);
		await expect(fs.stat(runtimeDir)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("talks to the successor when the old daemon disconnects just after welcome", async () => {
		const daemon = await scriptedDaemon([], { handoverOnWelcome: true });
		const dial = IpcConnection.connect.bind(IpcConnection);
		const connect = vi.spyOn(IpcConnection, "connect").mockImplementationOnce(async (endpoint, options) => {
			const conn = await dial(endpoint, options);
			const start = conn.start.bind(conn);
			// Deliver welcome and EOF in one turn so the old link is already closed before upgrade starts.
			vi.spyOn(conn, "start").mockImplementationOnce((onLine, onClose) => {
				let welcome: string | undefined;
				start(
					line => {
						welcome = line;
					},
					reason => {
						if (welcome !== undefined) onLine(welcome);
						onClose(reason);
					},
				);
			});
			return conn;
		});
		const connected = daemonClient("startup-only");
		try {
			const ping = connected.then(client => client.request({ op: "ping" }));
			expect(await withTimeout(ping, 3_000, "The daemon successor did not answer")).toEqual({
				pid: process.pid,
				build: daemonBuildId(),
			});
		} finally {
			connect.mockRestore();
			void connected.then(
				client => client.close(),
				() => {},
			);
			await daemon.close();
		}
	});

	it("converges two processes that start at once with no daemon on one daemon", async () => {
		const children = [0, 1].map(() =>
			Bun.spawn([process.execPath, path.join(FIXTURES, "daemon-client-pid.ts")], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
				env: parentEnv(),
			}),
		);
		try {
			const readers = children.map(child => lineReader(child.stdout));
			// Both are loaded and waiting before either may dial: the start really races.
			for (const next of readers) expect(await next("child ready")).toBe("ready");
			for (const child of children) {
				child.stdin.write("go\n");
				await child.stdin.flush();
			}
			const answers = await Promise.all(
				readers.map(async next => JSON.parse(await next("daemon pid")) as { pid?: number; error?: string }),
			);
			for (const answer of answers) if (answer.pid !== undefined) harness.track(answer.pid);
			expect(answers.map(answer => answer.error)).toEqual([undefined, undefined]);
			expect(answers[0].pid).toBe(answers[1].pid!);

			const probe = await probeDaemon();
			try {
				expect(probe?.welcome.daemon.pid).toBe(answers[0].pid!);
			} finally {
				probe?.close();
			}
		} finally {
			for (const child of children) child.kill("SIGKILL");
			await Promise.all(children.map(child => child.exited));
		}
	});

	it("starts the daemon outside the spawning process's cwd and project dotenv", async () => {
		// The shared daemon outlives its spawner and serves every project: holding a project dir as cwd
		// blocks removing it on Windows, and that project's dotenv values would reach every service (#22264).
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "omp-proj-"));
		try {
			await Bun.write(path.join(project, ".env"), "OMP_DAEMON_LAUNCH_PROBE=from-project-dotenv\n");
			const child = Bun.spawn([process.execPath, path.join(FIXTURES, "daemon-host-launch.ts")], {
				cwd: project,
				stdout: "pipe",
				stderr: "ignore",
				env: parentEnv(),
			});
			const answer = JSON.parse((await new Response(child.stdout).text()).trim()) as {
				pid?: number;
				probe?: string | null;
				error?: string;
			};
			await child.exited;
			if (answer.pid !== undefined) harness.track(answer.pid);
			expect(answer.error).toBeUndefined();
			// The spawner itself loaded the project's dotenv file.
			expect(answer.probe).toBe("from-project-dotenv");
			const launch = (await Bun.file(path.join(harness.dir, "daemon-launch.json")).json()) as {
				cwd: string;
				probe: string | null;
			};
			expect(await fs.realpath(launch.cwd)).toBe(await fs.realpath(harness.dir));
			expect(launch.probe).toBeNull();
		} finally {
			await fs.rm(project, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("starts the daemon outside the spawning process's tree", async () => {
		// PPID-walking tree killers (`pgrep -P`) would otherwise take the shared daemon down with one session (#22618).
		const { pid } = (await client()).welcome.daemon;
		const ppid = Process.fromPid(pid)?.ppid;
		expect(ppid).toBeNumber();
		expect(ppid).not.toBe(process.pid);
	});

	it("rejects a client holding the wrong token at once instead of retrying until the start timeout", async () => {
		const daemonPid = (await harness.client()).welcome.daemon.pid;
		// Keeps the daemon from idling out while the shared client is replaced.
		const keep = (await probeDaemon())!;
		await closeDaemonClient();
		const realToken = await fs.readFile(daemonTokenPath(), "utf8");
		try {
			await fs.writeFile(daemonTokenPath(), "not-the-daemon-token");
			// A retry loop would end in the 10s "did not answer" error instead of the daemon's verdict.
			await expect(daemonClient()).rejects.toThrow(/authentication failed/);
			// Nothing replaced the daemon that refused the token.
			expect((await keep.request({ op: "ping" })).pid).toBe(daemonPid);
		} finally {
			await fs.writeFile(daemonTokenPath(), realToken);
			keep.close();
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports a denied daemon socket without waiting for startup or launching a daemon",
		async () => {
			// Deny the native socket dial while leaving the daemon token readable.
			const blocked = path.join(harness.dir, "blocked");
			await fs.mkdir(blocked);
			await fs.symlink(path.join(blocked, "daemon.sock"), daemonEndpoint());
			await fs.chmod(blocked, 0o000);
			try {
				const startedAt = Date.now();
				await expect(daemonClient("startup-only")).rejects.toMatchObject({ code: "EACCES" });
				expect(Date.now() - startedAt).toBeLessThan(START_REJECT_BOUND_MS);
				expect(await Bun.file(daemonLaunchClaimPath()).exists()).toBe(false);
			} finally {
				await fs.chmod(blocked, 0o700);
			}
		},
	);

	it("reports a daemon that fails to start and backs off instead of respawning it per dial", async () => {
		// A store that is not a database fails every start the same way, before the daemon listens.
		// Everything stays local: no endpoint is ever reachable, so each dial fails at once.
		await Bun.write(daemonDbPath(), "not a sqlite database, not a sqlite database, not a sqlite database");
		await expect(daemonClient()).rejects.toThrow(/omp daemon failed to start at /);
		// Let any daemon still starting from that dial finish failing.
		await waitFor(() => !daemonLockHeld(), "failed daemon exit", 10_000);
		const recorded = await fs.readFile(daemonStartFailurePath(), "utf8");

		// Inside the backoff window a caller fails at once with the recorded diagnostic and spawns nothing.
		const startedAt = Date.now();
		await expect(daemonClient()).rejects.toThrow(/Next start attempt after/);
		expect(Date.now() - startedAt).toBeLessThan(START_REJECT_BOUND_MS);
		expect(daemonLockHeld()).toBe(false);
		expect(await fs.readFile(daemonStartFailurePath(), "utf8")).toBe(recorded);
	});

	// `BUN_OPTIONS=--preload <path>` cannot quote a path with whitespace.
	const launchHangs = it.skipIf(/\s/.test(os.tmpdir()));
	launchHangs("launches no second daemon until a hung one thaws, then joins that one", async () => {
		const pidLog = path.join(harness.dir, "hung-pids");
		const thaw = path.join(harness.dir, "thaw");
		const preload = path.join(harness.dir, "hang.ts");
		await Bun.write(
			preload,
			`import * as fs from "node:fs";
if (process.argv.includes(${JSON.stringify(DAEMON_WORKER_ARG)})) {
	fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");
	while (!fs.existsSync(${JSON.stringify(thaw)})) Bun.sleepSync(25);
}
`,
		);
		const previousOptions = process.env.BUN_OPTIONS;
		process.env.BUN_OPTIONS = `--preload ${preload.replaceAll("\\", "/")}`;
		try {
			const failed = await daemonClient().then(
				() => undefined,
				(error: Error) => error.message,
			);
			const [hung, ...extra] = (await fs.readFile(pidLog, "utf8")).trim().split("\n").map(Number);
			harness.track(hung, ...extra);
			expect(extra).toEqual([]);
			expect(failed).toContain(`Process ${hung} was launched but has not started`);

			await Bun.write(thaw, "");
			expect((await daemonClient()).welcome.daemon.pid).toBe(hung);
			expect((await fs.readFile(pidLog, "utf8")).trim()).toBe(String(hung));
		} finally {
			if (previousOptions === undefined) delete process.env.BUN_OPTIONS;
			else process.env.BUN_OPTIONS = previousOptions;
		}
	});

	it("probeDaemon resolves undefined and starts nothing when no daemon runs", async () => {
		expect(await probeDaemon()).toBeUndefined();
		// No token is created for a daemon that may not exist.
		expect(await Bun.file(daemonTokenPath()).exists()).toBe(false);

		// A token left by an exited daemon: probing dials once and still spawns nothing.
		await fs.writeFile(daemonTokenPath(), "stale-token", { mode: 0o600 });
		expect(await probeDaemon()).toBeUndefined();
		// A spawned daemon would take the lock well within this window.
		const deadline = Date.now() + 1_500;
		while (Date.now() < deadline) {
			expect(daemonLockHeld()).toBe(false);
			await Bun.sleep(50);
		}
	});

	it("rejects an aborted open and releases the lease its late answer grants", async () => {
		const daemon = await harness.client();
		const key = "abort-open";
		const controller = new AbortController();
		const opening = daemon.open(
			{
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key,
				proc: { ...shProc("read line; echo READY; exec sleep 60"), ready: { log: "^READY", timeoutMs: 30_000 } },
				policy: { hold: "leases", idleMs: 0 },
			},
			controller.signal,
		);
		const started = await waitFor(async () => {
			const { units } = await daemon.request({ op: "list", kind: "proc" });
			return units.find(unit => unit.key === key && unit.pids.length > 0);
		}, "unit launch");
		harness.track(...started.pids);
		controller.abort();
		// Not created earlier: Bun's `expect(promise).rejects` drives the event loop until the promise settles.
		await expect(opening).rejects.toThrow(/aborted/);

		// Readiness answers the abandoned open; the client must give the granted lease back.
		await daemon.request({ op: "send", unit: { kind: "proc", scope: GLOBAL_SCOPE, key }, data: "go\n" });
		// This client's connection stays open: only a released lease lets `idleMs: 0` stop the unit.
		await waitFor(async () => {
			const { unit } = await daemon.request({ op: "describe", unit: started.id });
			return unit.state === "exited" || unit.state === "failed";
		}, "the unleased unit to stop");
		await waitFor(() => !isAlive(started.pids[0]), "the unit process to exit");
	});

	it("fires onReconnect and redelivers an unacked completion after the daemon is killed", async () => {
		const daemon = await harness.client();
		const firstPid = daemon.welcome.daemon.pid;
		let reconnects = 0;
		const removeReconnect = daemon.onReconnect(() => {
			reconnects++;
		});
		const deliveries: { event: DaemonCompletionEvent; daemonPid: number }[] = [];
		const removeSink = daemon.onCompletion("owner-reconnect", event => {
			deliveries.push({ event, daemonPid: daemon.welcome.daemon.pid });
			// The first delivery stays unacked.
			if (deliveries.length === 1) throw new Error("sink failed before ack");
		});
		try {
			// Requests on one connection are handled in order: the subscription is in place after this.
			await daemon.request({ op: "ping" });
			// Leased: an unleased `idleMs: 0` unit is stopped as idle at once, and a stopped unit reports no completion.
			const proc = shProc("exit 3");
			await daemon.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "completes", owner: "owner-reconnect", proc });
			await waitFor(() => deliveries.length >= 1, "first completion delivery");
			// Crash the daemon with the completion unacked and no request in flight.
			process.kill(firstPid, "SIGKILL");
			const redelivered = await waitFor(
				() => deliveries.find(delivery => delivery.daemonPid !== firstPid),
				"redelivery from the respawned daemon",
				40_000,
			);
			harness.track(redelivered.daemonPid);
			expect(reconnects).toBeGreaterThanOrEqual(1);
			expect(redelivered.event.completionId).toBe(deliveries[0].event.completionId);
			expect(redelivered.event.unit).toMatchObject({ key: "completes", exitCode: 3 });
		} finally {
			removeSink();
			removeReconnect();
		}
	});

	it("tunnels bytes sent immediately after attach to a proc unit and its output back", async () => {
		const daemon = await harness.client();
		const { unit } = await daemon.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "cat", proc: shProc("exec cat") });
		harness.track(...unit.pids);
		const tunnel = await daemon.attach(unit.id);
		try {
			// Written before any reader is installed on either side.
			tunnel.send("first line\n");
			tunnel.send(new TextEncoder().encode("second line\n"));
			let received = "";
			const decoder = new TextDecoder();
			tunnel.start(
				chunk => {
					received += decoder.decode(chunk, { stream: true });
				},
				() => {},
			);
			await waitFor(() => received.includes("second line\n"), "echoed tunnel bytes");
			expect(received).toBe("first line\nsecond line\n");
		} finally {
			tunnel.close();
		}
	});
});

describe("daemon client process-field validation", () => {
	function wireUnit(processStart?: unknown) {
		const unit: UnitSnapshot = {
			id: "process-fields",
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "process-fields",
			label: "Process fields",
			generation: "generation-1",
			state: "running",
			pids: [],
			createdAt: 1,
			startedAt: 1,
			restartCount: 0,
			outputBytes: 0,
			leases: 0,
			policy: { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
			supervised: true,
		};
		return processStart === undefined ? unit : { ...unit, processStart };
	}

	const operations: DaemonOp[] = [
		{ op: "list" },
		{ op: "open", kind: "proc", scope: GLOBAL_SCOPE, key: "process-fields" },
		{ op: "describe", unit: "process-fields" },
		{ op: "stop", unit: "process-fields", timeoutMs: 0 },
		{ op: "detach", unit: "process-fields" },
		{ op: "restart", unit: "process-fields" },
		{ op: "mode", unit: "process-fields", mode: "persist" },
		{ op: "logs", unit: "process-fields", lines: 1, head: false, follow: false, timeoutMs: 0 },
		{ op: "wait", unit: "process-fields", for: "ready", timeoutMs: 0 },
		{ op: "send", unit: "process-fields" },
		{ op: "attach", unit: "process-fields" },
		{
			op: "register",
			kind: "external",
			scope: GLOBAL_SCOPE,
			key: "process-fields",
			label: "External",
			pid: process.pid,
		},
	];

	it("rejects malformed launch ages and accepts omitted and finite ages over IPC", async () => {
		let age: string | undefined;
		const daemon = await scriptedDaemon([], {
			respond(request, connection) {
				const suffix = age === undefined ? "" : `,"launchedMsAgo":${age}`;
				// Overflowing JSON numbers exercise Infinity, which JSON.stringify would replace with null.
				connection.send(
					`{"id":${JSON.stringify(request.id)},"ok":true,"result":{"unit":${JSON.stringify(wireUnit())},"created":true${suffix}}}`,
				);
			},
		});
		try {
			const connected = await daemonClient();
			for (age of ["null", '""', '"12"', "false", "[]", "{}", "1e400", "-1e400"]) {
				await expect(connected.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "process-fields" })).rejects.toThrow(
					"result.launchedMsAgo must be a finite number",
				);
			}
			for (const value of [undefined, 0, -1, 12.5]) {
				age = value === undefined ? undefined : String(value);
				const opened = await connected.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "process-fields" });
				expect(opened.launchedMsAgo).toBe(value);
			}
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});

	it("validates processStart on every snapshot result without interpreting module payloads", async () => {
		let mark: unknown;
		const modulePayload = { unit: { processStart: null }, launchedMsAgo: "module-owned data" };
		const resultFor = (op: DaemonOp["op"]) =>
			op === "call"
				? { result: modulePayload }
				: op === "list"
					? { units: [wireUnit(), wireUnit(mark)] }
					: { unit: wireUnit(mark), created: true, matched: false };
		const daemon = await scriptedDaemon([], {
			respond(request, connection) {
				connection.send(JSON.stringify({ id: request.id, ok: true, result: resultFor(request.op) }));
			},
		});
		try {
			const connected = await daemonClient();
			for (mark of [null, "", 0, false, [], {}]) {
				for (const operation of operations) {
					await expect(connected.request(operation)).rejects.toThrow(
						"unit.processStart must be a non-empty string",
					);
				}
			}
			// The old parser checked length, not trimmed length, and allowed older peers to omit the mark.
			for (mark of [undefined, "boot:123", " "]) {
				for (const operation of operations) {
					const received: unknown = await connected.request(operation);
					expect(received).toEqual(resultFor(operation.op));
				}
			}
			const received: unknown = await connected.call("example", "payload");
			expect(received).toEqual(modulePayload);
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});

	it("drops malformed unit, notify and completion snapshots without acknowledging the completion", async () => {
		const delivered: DaemonEvent[] = [];
		const acks: string[] = [];
		let queued: unknown[] = [];
		const events = (mark: unknown, completionId: string) => [
			{ ev: "unit", unit: wireUnit(mark) },
			{
				ev: "notify",
				owner: "process-owner",
				unit: wireUnit(mark),
				pattern: "ready",
				lines: ["ready"],
				omitted: 0,
				stopped: false,
			},
			{ ev: "completed", owner: "process-owner", completionId, unit: wireUnit(mark) },
		];
		const daemon = await scriptedDaemon([], {
			respond(request, connection) {
				if (request.op === "subscribe") acks.push(...(request.acks ?? []));
				if (request.op === "ping") {
					for (const event of queued) connection.send(JSON.stringify(event));
					queued = [];
				}
				connection.send(JSON.stringify({ id: request.id, ok: true, result: {} }));
			},
		});
		try {
			const connected = await daemonClient();
			connected.onUnit(event => {
				delivered.push(event);
			});
			connected.onNotify("process-owner", event => {
				delivered.push(event);
			});
			connected.onCompletion("process-owner", event => {
				delivered.push(event);
			});
			for (const mark of [null, "", 0, false, [], {}]) {
				queued = events(mark, "invalid-then-valid");
				await connected.request({ op: "ping" });
				await connected.request({ op: "ping" });
				expect(delivered).toHaveLength(0);
				expect(acks).toEqual([]);
			}
			const expected = [...events(undefined, "legacy"), ...events("boot:123", "invalid-then-valid")];
			queued = [...expected];
			await connected.request({ op: "ping" });
			await waitFor(() => acks.length === 2, "valid completion acknowledgements");
			const received: unknown = delivered;
			expect(received).toEqual(expected);
			expect(acks).toEqual(["legacy", "invalid-then-valid"]);
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});

	it("validates the separate attach reply before exposing a tunnel", async () => {
		let mark: unknown;
		const daemon = await scriptedDaemon([], {
			respond(request, connection) {
				connection.send(JSON.stringify({ id: request.id, ok: true, result: { unit: wireUnit(mark) } }));
			},
		});
		try {
			const connected = await daemonClient();
			for (mark of [null, "", 0, false, [], {}]) {
				await expect(connected.attach("process-fields")).rejects.toThrow(
					"unit.processStart must be a non-empty string",
				);
			}
			for (mark of [undefined, "boot:123"]) {
				const tunnel = await connected.attach("process-fields");
				try {
					const received: unknown = tunnel.unit;
					expect(received).toEqual(wireUnit(mark));
				} finally {
					tunnel.close();
				}
			}
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});

	it("still releases an abandoned open lease when its late process fields are invalid", async () => {
		const openingRequest = Promise.withResolvers<{ request: DaemonRequest; connection: IpcConnection }>();
		const released = Promise.withResolvers<string>();
		const daemon = await scriptedDaemon([], {
			respond(request, connection) {
				if (request.op === "open") {
					openingRequest.resolve({ request, connection });
					return;
				}
				if (request.op === "release") released.resolve(request.lease);
				connection.send(JSON.stringify({ id: request.id, ok: true, result: {} }));
			},
		});
		try {
			const connected = await daemonClient();
			const controller = new AbortController();
			const opening = connected.open(
				{ kind: "proc", scope: GLOBAL_SCOPE, key: "process-fields" },
				controller.signal,
			);
			const late = await openingRequest.promise;
			controller.abort();
			await expect(opening).rejects.toThrow(/aborted/);
			late.connection.send(
				JSON.stringify({
					id: late.request.id,
					ok: true,
					result: { unit: wireUnit(""), launchedMsAgo: "invalid", created: true, lease: "late-lease" },
				}),
			);
			expect(await released.promise).toBe("late-lease");
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});
});

describe("daemon client leased-open wire shapes", () => {
	it("rejects malformed open, describe and release answers at the socket boundary", async () => {
		let result: unknown;
		const daemon = await scriptedDaemon([], {
			respond(request, connection) {
				connection.send(JSON.stringify({ id: request.id, ok: true, result }));
			},
		});
		try {
			const connected = await daemonClient();
			const unit: UnitSnapshot = {
				id: "wire",
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: "wire",
				label: "wire",
				generation: "string-generation",
				state: "running",
				pids: [],
				createdAt: 0,
				startedAt: 0,
				restartCount: 0,
				outputBytes: 0,
				leases: 0,
				policy: { hold: "detached", idleMs: 0, onIdle: "flush-stop", restart: "always", survive: "detached" },
				supervised: true,
			};
			for (const malformed of [
				null,
				[],
				{},
				{ created: false },
				{ unit: {}, created: false },
				{ unit, created: "false" },
				{ unit, created: false, lease: 123 },
			]) {
				result = malformed;
				await expect(connected.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "wire" })).rejects.toThrow();
			}
			for (const patch of [
				{ generation: 1 },
				{ leases: -1 },
				{ pids: ["1"] },
				{ state: "idle" },
				{ policy: { ...unit.policy, idleMs: -1 } },
				{ supervised: "yes" },
			]) {
				result = { unit: { ...unit, ...patch } };
				await expect(connected.request({ op: "describe", unit: "wire" })).rejects.toThrow();
			}
			result = null;
			await expect(connected.release("lease")).rejects.toThrow("result must be an object");
			result = { unit: { ...unit, futureField: { version: 2 } }, created: false, futureResult: true };
			const opened = await connected.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "wire", lease: false });
			expect(opened.lease).toBeUndefined();
			expect(opened.unit.policy).toEqual(unit.policy);
			expect(opened.unit.generation).toBe("string-generation");
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});
});
