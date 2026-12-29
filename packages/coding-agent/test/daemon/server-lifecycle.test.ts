// Integration tests — real timers are required (ts-no-test-timers exception): real native listeners,
// locks and children cross startup/shutdown awaits. Scope-loss cases await the daemon's own interval;
// other cases use barriers at bind or orphan termination, never a sleep to guess when startup reached it.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { FileLock, IpcServer, Process, TouchBroker } from "@oh-my-pi/pi-natives";
import * as utils from "@oh-my-pi/pi-utils";
import { logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { isSameProcess, processStartTime } from "../../src/daemon/children";
import { daemonDbPath, daemonEndpoint, daemonTouchEndpoint } from "../../src/daemon/paths";
import {
	DAEMON_DIR_ENV,
	DAEMON_IDLE_EXIT_GRACE_ENV,
	DAEMON_RESUME_ENV,
	DAEMON_TCP_ENV,
	GLOBAL_SCOPE,
	type UnitPolicy,
	type UnitSnapshot,
} from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { DaemonStore, readStoredUnits } from "../../src/daemon/store";
import { DaemonConn, pidAlive, shProc, until } from "../fixtures/daemon-proc-harness";

const TOKEN = "daemon-lifecycle-test";
const ENV_KEYS = [DAEMON_DIR_ENV, DAEMON_IDLE_EXIT_GRACE_ENV, DAEMON_TCP_ENV, DAEMON_RESUME_ENV] as const;

/** A connection probe, including for the touch socket whose protocol is not the control handshake. */
function acceptsConnection(endpoint: string): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const socket = net.createConnection(endpoint);
	const finish = (accepted: boolean): void => {
		socket.destroy();
		resolve(accepted);
	};
	socket.once("connect", () => finish(true));
	socket.once("error", () => finish(false));
	return promise;
}

describe.skipIf(process.platform === "win32")("daemon startup and shutdown boundaries", () => {
	let temp: TempDir;
	let runtimeDir: string;
	let previousEnv: Array<string | undefined>;
	let running: Promise<unknown> | undefined;
	let shutdown: (() => Promise<void>) | undefined;
	let bound: PromiseWithResolvers<void>;
	let afterBind: (() => Promise<void>) | undefined;
	let scopeLeasePath: string | undefined;
	let onRelease: (() => void) | undefined;
	let closedAtRelease: boolean | undefined;
	const transports: Array<IpcServer | TouchBroker> = [];
	const liveTransports = new Set<IpcServer | TouchBroker>();
	const connections: DaemonConn[] = [];
	const children: Bun.Subprocess[] = [];
	const unitPids = new Map<number, number | undefined>();
	const releaseBarriers: Array<() => void> = [];

	function captureClose(transport: IpcServer | TouchBroker): void {
		transports.push(transport);
		liveTransports.add(transport);
		const close = transport.close.bind(transport);
		vi.spyOn(transport, "close").mockImplementation(async () => {
			await close();
			liveTransports.delete(transport);
		});
	}

	beforeEach(async () => {
		temp = TempDir.createSync("@daemon-lifecycle-");
		// Both native endpoints fall back outside the runtime dir, and remain reachable if it disappears.
		runtimeDir = temp.join("long-runtime-".repeat(12));
		previousEnv = ENV_KEYS.map(key => process.env[key]);
		process.env[DAEMON_DIR_ENV] = runtimeDir;
		process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = "60000";
		delete process.env[DAEMON_TCP_ENV];
		delete process.env[DAEMON_RESUME_ENV];
		running = undefined;
		shutdown = undefined;
		afterBind = undefined;
		scopeLeasePath = undefined;
		onRelease = undefined;
		closedAtRelease = undefined;
		bound = Promise.withResolvers<void>();
		await fs.mkdir(runtimeDir, { mode: 0o700 });
		await Bun.write(path.join(runtimeDir, "token"), TOKEN);
		expect(daemonEndpoint().startsWith(runtimeDir)).toBe(false);
		expect(daemonTouchEndpoint().startsWith(runtimeDir)).toBe(false);

		// Keep this in-process daemon from renaming the test runner's OS thread.
		vi.spyOn(utils, "setProcessName").mockImplementation(() => {});
		const register = postmortem.register.bind(postmortem);
		vi.spyOn(postmortem, "register").mockImplementation((id, cleanup, options) => {
			if (id === "omp-daemon") {
				shutdown = async () => {
					await cleanup(postmortem.Reason.SIGTERM);
				};
			}
			return register(id, cleanup, options);
		});
		// Record the first acquired native lock in or beside this scope, not a fixed lease filename.
		const scope = path.resolve(runtimeDir);
		const acquire = FileLock.tryAcquire.bind(FileLock);
		vi.spyOn(FileLock, "tryAcquire").mockImplementation(lockPath => {
			const lock = acquire(lockPath);
			if (scopeLeasePath !== undefined || !lockPath.startsWith(scope) || !lock.acquired) return lock;
			scopeLeasePath = lockPath;
			const release = lock.release.bind(lock);
			vi.spyOn(lock, "release").mockImplementation(() => {
				closedAtRelease = liveTransports.size === 0;
				onRelease?.();
				release();
			});
			return lock;
		});
		const touch = TouchBroker.listen.bind(TouchBroker);
		vi.spyOn(TouchBroker, "listen").mockImplementation(async (...args) => {
			const server = await touch(...args);
			captureClose(server);
			return server;
		});
		const listen = IpcServer.listen.bind(IpcServer);
		vi.spyOn(IpcServer, "listen").mockImplementation(async (...args) => {
			const server = await listen(...args);
			captureClose(server);
			bound.resolve();
			await afterBind?.();
			return server;
		});
	});

	afterEach(async () => {
		for (const release of releaseBarriers.splice(0)) release();
		await shutdown?.().catch(() => {});
		await running;
		for (const connection of connections.splice(0)) await connection.close();
		for (const transport of transports.splice(0)) await transport.close();
		liveTransports.clear();
		vi.restoreAllMocks();
		for (const [pid, startedAt] of unitPids) {
			if (isSameProcess(pid, startedAt)) await Process.fromPid(pid)?.terminate({ group: true, timeoutMs: 2_000 });
		}
		unitPids.clear();
		for (const child of children.splice(0)) {
			child.kill();
			await child.exited;
		}
		for (const [index, key] of ENV_KEYS.entries()) {
			const value = previousEnv[index];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await temp.remove();
	});

	function start(): Promise<unknown> {
		// Settle expected failures into values so a shutdown rejection never goes unhandled.
		running = startDaemonFromEnvironment().then(
			() => undefined,
			(error: unknown) => error,
		);
		return running;
	}

	async function connect(): Promise<DaemonConn> {
		await bound.promise;
		const connection = await DaemonConn.connect(daemonEndpoint(), TOKEN, () => {});
		connections.push(connection);
		return connection;
	}

	function recordedLeasePath(): string {
		if (scopeLeasePath === undefined) throw new Error("the daemon took no scope lease");
		return scopeLeasePath;
	}

	function expectLockReleased(): void {
		const lock = FileLock.tryAcquire(recordedLeasePath());
		try {
			expect(lock.acquired).toBe(true);
		} finally {
			lock.release();
		}
	}

	it("releases its scope lease when an empty token makes startup fail before the daemon runs", async () => {
		await Bun.write(path.join(runtimeDir, "token"), "");

		expect(await start()).toMatchObject({ name: "DaemonStartError", cause: { code: "EEXIST" } });
		expect(transports).toHaveLength(0);
		expectLockReleased();
	}, 10_000);

	it("closes the touch endpoint it bound and releases its lock when the control endpoint cannot be bound", async () => {
		const touch = daemonTouchEndpoint();
		const failure = new Error("control endpoint refused");
		let touchServed: boolean | undefined;
		vi.spyOn(IpcServer, "listen").mockImplementation(async () => {
			touchServed = await acceptsConnection(touch);
			throw failure;
		});

		expect(await start()).toMatchObject({ name: "DaemonStartError", cause: failure });

		// The caller sees a failed start: nothing it no longer owns may still answer clients.
		expect(touchServed).toBe(true);
		expect(transports).toHaveLength(1);
		expect(closedAtRelease).toBe(true);
		expect(await acceptsConnection(touch)).toBe(false);
		expectLockReleased();
	}, 10_000);

	it("closes both endpoints and releases its lock when the runtime dir disappears during bind", async () => {
		const endpoint = daemonEndpoint();
		const touch = daemonTouchEndpoint();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		afterBind = () => fs.rm(runtimeDir, { recursive: true, force: true });

		expect(await start()).toBeUndefined();

		expect(transports).toHaveLength(2);
		expect(closedAtRelease).toBe(true);
		expect(await acceptsConnection(endpoint)).toBe(false);
		expect(await acceptsConnection(touch)).toBe(false);
		expect(warn).toHaveBeenCalledWith("Daemon runtime dir was deleted; releasing the scope", {
			reason: "runtime dir was deleted",
			endpoint,
			runtimeDir,
		});
	}, 15_000);

	it("closes listeners, settles run and releases the lock even when one unit's stop rejects", async () => {
		const run = start();
		const connection = await connect();
		const failed = await connection.openProc("stop-refused", shProc("exec sleep 60", temp.path()), {
			policy: { hold: "persist" },
		});
		for (const pid of failed.unit.pids) unitPids.set(pid, processStartTime(pid));
		const other = await connection.openProc("still-stopped", shProc("exec sleep 60", temp.path()), {
			policy: { hold: "persist" },
		});
		for (const pid of other.unit.pids) unitPids.set(pid, processStartTime(pid));
		const failure = new Error("terminate failed");
		const fromPid = Process.fromPid.bind(Process);
		vi.spyOn(Process, "fromPid").mockImplementation(pid => {
			const processRef = fromPid(pid);
			if (processRef && pid === failed.unit.pids[0]) {
				const terminate = processRef.terminate.bind(processRef);
				vi.spyOn(processRef, "terminate").mockImplementation(async (...args) => {
					await terminate(...args);
					// Keep the real exit callback inside the daemon's lifetime even when stop reports a failure.
					await until(() => {
						const unit = readStoredUnits(daemonDbPath()).find(unit => unit.id === failed.unit.id);
						return unit?.snapshot.state === "exited" ? true : undefined;
					}, "the failed stop's exit to settle");
					throw failure;
				});
			}
			return processRef;
		});

		const stopped = shutdown!().catch((error: unknown) => error);
		const outcome = await run;
		expect(await stopped).toBe(outcome);
		expect(outcome).toBeInstanceOf(AggregateError);
		expect((outcome as AggregateError).errors).toEqual([failure]);
		await until(() => (pidAlive(other.unit.pids[0]) ? undefined : true), "the other unit to stop");
		expect(closedAtRelease).toBe(true);
		expect(await acceptsConnection(daemonEndpoint())).toBe(false);
		expect(await acceptsConnection(daemonTouchEndpoint())).toBe(false);
		expectLockReleased();
	}, 15_000);

	it("refuses clients during a pending bind and closes the returned server before releasing the lock", async () => {
		const returnBind = Promise.withResolvers<void>();
		releaseBarriers.push(returnBind.resolve);
		afterBind = () => returnBind.promise;
		const run = start();
		await bound.promise;

		const stopped = shutdown!();
		expect(FileLock.isHeld(recordedLeasePath())).toBe(true);
		expect(closedAtRelease).toBeUndefined();
		await expect(DaemonConn.connect(daemonEndpoint(), TOKEN, () => {})).rejects.toThrow();
		returnBind.resolve();
		await stopped;

		expect(await run).toBeUndefined();
		expect(transports).toHaveLength(2);
		expect(closedAtRelease).toBe(true);
		expect(await acceptsConnection(daemonEndpoint())).toBe(false);
		expect(await acceptsConnection(daemonTouchEndpoint())).toBe(false);
		expectLockReleased();
	}, 15_000);

	it("retires in-flight recovery before shutdown settles, leaves later records untouched and never binds", async () => {
		const policy: UnitPolicy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };
		const store = DaemonStore.open(daemonDbPath());
		try {
			for (const key of ["orphan-a", "orphan-b"]) {
				const child = Bun.spawn(["sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
				children.push(child);
				const processRef = Process.fromPid(child.pid);
				expect(processRef?.groupId()).toBe(child.pid);
				const processStart = processRef?.startMark;
				if (!processStart) throw new Error("The recovery fixture requires a kernel process start mark");
				const identity = { id: key, kind: "proc", scope: GLOBAL_SCOPE, key, label: key };
				store.saveUnit({
					...identity,
					policy,
					proc: shProc("exec sleep 60", temp.path()),
					pid: child.pid,
					pidStartedAt: processStartTime(child.pid),
					outputOffset: 0,
					completion: { capable: false },
					pendingCompletions: [],
					snapshot: {
						...identity,
						policy,
						generation: key,
						state: "running",
						pids: [child.pid],
						processStart,
						createdAt: 1,
						startedAt: 1,
						restartCount: 0,
						outputBytes: 0,
						leases: 0,
						supervised: true,
					},
				});
			}
		} finally {
			store.close();
		}
		const reaping = Promise.withResolvers<number>();
		const finishReaping = Promise.withResolvers<void>();
		releaseBarriers.push(finishReaping.resolve);
		const terminated: number[] = [];
		const fromPid = Process.fromPid.bind(Process);
		vi.spyOn(Process, "fromPid").mockImplementation(pid => {
			const processRef = fromPid(pid);
			if (!processRef || !children.some(child => child.pid === pid)) return processRef;
			const terminate = processRef.terminate.bind(processRef);
			vi.spyOn(processRef, "terminate").mockImplementation(async (...args) => {
				terminated.push(pid);
				if (terminated.length === 1) {
					reaping.resolve(pid);
					await finishReaping.promise;
				}
				return terminate(...args);
			});
			return processRef;
		});
		let statesAtRelease: Array<[string, UnitSnapshot["state"]]> | undefined;
		onRelease = () => {
			statesAtRelease = readStoredUnits(daemonDbPath()).map(unit => [unit.key, unit.snapshot.state]);
		};
		const run = start();
		const pid = await reaping.promise;
		const reaped = children.findIndex(child => child.pid === pid) === 0 ? "orphan-a" : "orphan-b";
		const untouched = reaped === "orphan-a" ? "orphan-b" : "orphan-a";

		const stopped = shutdown!();
		finishReaping.resolve();
		await stopped;

		expect(await run).toBeUndefined();
		expect(terminated).toEqual([pid]);
		expect(readStoredUnits(daemonDbPath()).find(unit => unit.key === reaped)?.snapshot).toMatchObject({
			state: "exited",
			pids: [],
			exitReason: "daemon exited",
		});
		expect(new Map(statesAtRelease).get(reaped)).toBe("exited");
		expect(new Map(statesAtRelease).get(untouched)).toBe("running");
		expect(pidAlive(children.find(child => child.pid !== pid)!.pid)).toBe(true);
		expect(transports).toHaveLength(0);
		expect(await acceptsConnection(daemonEndpoint())).toBe(false);
		expect(closedAtRelease).toBe(true);
		expectLockReleased();
	}, 15_000);

	it.each(["socket was deleted", "runtime dir was deleted", "runtime dir was replaced"] as const)(
		"warns with the scope paths before shutdown when the %s",
		async reason => {
			const endpoint = daemonEndpoint();
			const run = start();
			const connection = await connect();
			expect((await connection.request({ op: "ping" })).pid).toBe(process.pid);
			let warnedBeforeClose = false;
			const warn = vi.spyOn(logger, "warn").mockImplementation((_message, fields) => {
				if (fields?.reason === reason) {
					warnedBeforeClose = liveTransports.size === 2 && closedAtRelease === undefined;
				}
			});

			if (reason === "socket was deleted") await fs.unlink(endpoint);
			else if (reason === "runtime dir was deleted") await fs.rm(runtimeDir, { recursive: true, force: true });
			else {
				await fs.rename(runtimeDir, `${runtimeDir}.old`);
				await fs.mkdir(runtimeDir, { mode: 0o700 });
			}

			expect(await run).toBeUndefined();
			expect(warn).toHaveBeenCalledWith(`Daemon ${reason}; releasing the scope`, { reason, endpoint, runtimeDir });
			expect(warnedBeforeClose).toBe(true);
			expect(closedAtRelease).toBe(true);
			expect(await acceptsConnection(endpoint)).toBe(false);
			expect(await acceptsConnection(daemonTouchEndpoint())).toBe(false);
		},
		15_000,
	);
});
