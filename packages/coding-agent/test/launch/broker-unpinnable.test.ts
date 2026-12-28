// Real unified daemon and real child processes whose native pin (`Process.fromPid`)
// fails or cannot read a start mark. Each `list` refreshes the unit table deterministically,
// and real timers/processes are required because native pidfd/startMark seams are exercised.
import { describe, expect, it, spyOn } from "bun:test";
import { Process } from "@oh-my-pi/pi-natives";
import * as children from "../../src/daemon/children";
import { probeDaemon } from "../../src/daemon/client";
import { daemonDbPath } from "../../src/daemon/paths";
import type { DaemonClient, UnitPolicy, UnitSnapshot } from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { DaemonStore, readStoredUnits, type StoredUnit } from "../../src/daemon/store";
import { IsolatedDaemon, marklessPin, waitFor } from "../fixtures/daemon-harness";

const NAME = "unpinnable";

async function startDaemon(): Promise<{ client: DaemonClient; finished: Promise<void> }> {
	const finished = startDaemonFromEnvironment();
	const client = await waitFor(probeDaemon, "in-process daemon to listen");
	return { client, finished };
}

async function snapshotOf(client: DaemonClient): Promise<UnitSnapshot> {
	const { units } = await client.request({ op: "list" });
	const unit = units.find(entry => entry.key === NAME);
	if (!unit) throw new Error(`service ${NAME} not listed`);
	return unit;
}

async function waitForExit(client: DaemonClient): Promise<UnitSnapshot> {
	const waited = await client.request({ op: "wait", unit: NAME, for: "exit", timeoutMs: 5_000 });
	expect(waited.matched).toBe(true);
	return snapshotOf(client);
}

/** Whether signal 0 reaches `pid`: a process holds it. */
function signalReaches(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * `Process.fromPid` for `pid`, failing (as with no descriptor left) while `pinnable.now` is
 * false, and counting the failures; while `pinnable.markless` is true, it pins but its
 * `startMark` cannot be read (`null`, as with the boot id unreadable). Every other pid pins as
 * usual.
 */
function spyOnPin(pid: () => number | undefined) {
	const realFromPid = Process.fromPid.bind(Process);
	const pinnable = { now: true, failures: 0, markless: false };
	const spy = spyOn(Process, "fromPid").mockImplementation(candidate => {
		if (candidate !== pid()) return realFromPid(candidate);
		if (!pinnable.now) {
			pinnable.failures++;
			return null;
		}
		const real = realFromPid(candidate);
		if (!real || !pinnable.markless) return real;
		pinnable.failures++;
		return marklessPin(real);
	});
	return { pinnable, spy };
}

interface DaemonFixture {
	client: DaemonClient;
	pinnable: { now: boolean; failures: number; markless: boolean };
}

/** Until `pid` no longer runs (reaped, or a zombie): the test runner bounds the wait. */
async function untilNotRunning(pid: number): Promise<void> {
	while (Process.fromPid(pid)?.status() === "running") await Bun.sleep(20);
}

/**
 * Starts a detached service under a first daemon, shuts that daemon down, and starts a second
 * one, which recovers the record. `unpinnableFrom` says when `Process.fromPid` starts failing
 * for the service: from the second daemon's recovery on, or only once it has recovered it.
 */
async function withRecoveredDetachedDaemon(
	unpinnableFrom: "recovery" | "refresh",
	body: (daemon: DaemonFixture, pid: number) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	let pid: number | undefined;

	const first = await startDaemon();
	try {
		const started = await first.client.open({
			kind: "proc",
			scope: { kind: "project", dir: isolated.dir },
			key: NAME,
			proc: {
				application: process.execPath,
				args: ["-e", 'Bun.serve({ port: 0, fetch() { return new Response("ok"); } })'],
				env: {},
				cwd: isolated.dir,
				pty: false,
			},
			policy: { hold: "detached", restart: "no", survive: "detached" },
		});
		pid = started.unit.pids[0];
		if (pid === undefined) throw new Error("detached service has no pid");
	} finally {
		await first.client.request({ op: "shutdown" }).catch(() => undefined);
		first.client.close();
		await first.finished;
	}

	const daemonPid = pid;
	const { pinnable, spy } = spyOnPin(() => daemonPid);
	pinnable.now = unpinnableFrom !== "recovery";
	const second = await startDaemon();
	try {
		const recovered = await snapshotOf(second.client);
		expect({ state: recovered.state, pid: recovered.pids[0] }).toEqual({ state: "running", pid: daemonPid });
		pinnable.now = false;
		await body({ client: second.client, pinnable }, daemonPid);
	} finally {
		spy.mockRestore();
		await second.client.request({ op: "stop", unit: NAME, timeoutMs: 2_000 }).catch(() => undefined);
		await second.client.request({ op: "shutdown" }).catch(() => undefined);
		second.client.close();
		await second.finished;
		const processRef = Process.fromPid(daemonPid);
		if (processRef?.status() === "running") {
			await processRef.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 });
		}
		process.title = previousTitle;
		await isolated.dispose();
	}
}

/** Five refreshes (each `list`) that leave the service `pid` running, with as many failed pins. */
async function expectRunningUnpinned(
	{ client, pinnable }: DaemonFixture,
	pid: number,
	state: UnitSnapshot["state"] = "running",
): Promise<void> {
	const failuresBefore = pinnable.failures;
	for (let refresh = 0; refresh < 5; refresh++) {
		const unit = await snapshotOf(client);
		expect({ state: unit.state, pid: unit.pids[0] }).toEqual({ state, pid });
		expect(signalReaches(pid)).toBe(true);
	}
	expect(pinnable.failures - failuresBefore).toBeGreaterThanOrEqual(5);
}

/**
 * The service stays running across refreshes while it cannot be pinned; once it is killed,
 * signal 0 no longer reaches it and the record settles — the control that the probe is no constant.
 */
async function expectRunningUntilKilled(daemon: DaemonFixture, pid: number): Promise<void> {
	await expectRunningUnpinned(daemon, pid);
	process.kill(pid, "SIGKILL");
	expect(["exited", "failed"]).toContain((await waitForExit(daemon.client)).state);
}

describe("daemon with a detached service it cannot pin", () => {
	it("recovers a detached service that cannot be pinned but still runs", async () => {
		await withRecoveredDetachedDaemon("recovery", expectRunningUntilKilled);
	}, 20_000);

	it("keeps a recovered detached service running when it can no longer be pinned", async () => {
		await withRecoveredDetachedDaemon("refresh", expectRunningUntilKilled);
	}, 20_000);

	it("stops a detached service it cannot pin through a later pin, never by its pid", async () => {
		await withRecoveredDetachedDaemon("refresh", async (daemon, pid) => {
			await daemon.client.request({ op: "stop", unit: NAME, timeoutMs: 200 });
			// The stop could not pin the process: nothing was signalled, and it stays stopping.
			await expectRunningUnpinned(daemon, pid, "stopping");
			daemon.pinnable.now = true;
			const settled = await waitForExit(daemon.client);
			expect({ state: settled.state, pid: settled.pids.at(0) }).toEqual({ state: "exited", pid: undefined });
			// Killed: it no longer runs (a zombie not yet reaped counts as ended).
			await untilNotRunning(pid);
		});
	}, 20_000);

	it("stops a detached service whose mark cannot be read through a later pin, never taking it for gone", async () => {
		await withRecoveredDetachedDaemon("refresh", async (daemon, pid) => {
			// The process pins, but its mark cannot be read (the boot id unreadable): no mark
			// to compare, so the stop kills nothing and the record stays.
			daemon.pinnable.now = true;
			daemon.pinnable.markless = true;
			await daemon.client.request({ op: "stop", unit: NAME, timeoutMs: 200 });
			await expectRunningUnpinned(daemon, pid, "stopping");
			// Once the mark reads again, a refresh pins the process and kills it.
			daemon.pinnable.markless = false;
			const settled = await waitForExit(daemon.client);
			expect({ state: settled.state, pid: settled.pids.at(0) }).toEqual({ state: "exited", pid: undefined });
			await untilNotRunning(pid);
		});
	}, 20_000);
});

/**
 * Starts a long-lived Bun service (detached or pipe) under a fresh daemon while no start mark can be
 * read, so its record has no mark: every pin fails (as with no descriptor left) for a detached
 * service; a pipe service, which the daemon kills when it cannot pin it at spawn, is pinned without a
 * readable mark. Then pins work again, and `body` runs with the service's pid, its real mark, and a
 * store-write switch. While `failing.now`, every pin but the test's own fails. The service is stopped
 * afterwards.
 */
async function withMarklessDaemon(
	detached: boolean,
	body: (
		client: DaemonClient,
		pid: number,
		mark: string | null | undefined,
		io: { writable: boolean },
		failing: { now: boolean; onFailure?: () => void },
	) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	const realFromPid = Process.fromPid.bind(Process);
	const failing: { now: boolean; markless: boolean; onFailure?: () => void } = { now: true, markless: !detached };
	const pinSpy = spyOn(Process, "fromPid").mockImplementation(candidate => {
		if (!failing.now || candidate === process.pid) return realFromPid(candidate);
		failing.onFailure?.();
		const real = failing.markless ? realFromPid(candidate) : null;
		return real && marklessPin(real);
	});
	const io = { writable: true };
	const realSave = DaemonStore.prototype.saveUnit;
	const saveSpy = spyOn(DaemonStore.prototype, "saveUnit").mockImplementation(function (
		this: DaemonStore,
		unit: StoredUnit,
	) {
		if (unit.key === NAME && !io.writable) throw new Error("attempt to write a readonly database");
		realSave.call(this, unit);
	});
	const active = await startDaemon();
	try {
		const started = await active.client.open({
			kind: "proc",
			scope: { kind: "project", dir: isolated.dir },
			key: NAME,
			proc: {
				application: process.execPath,
				args: ["-e", "process.stdin.once('data', () => process.exit(0)); setInterval(() => {}, 60_000);"],
				env: {},
				cwd: isolated.dir,
				pty: false,
			},
			policy: { hold: "persist", restart: "no", survive: detached ? "detached" : "exec" },
		});
		const pid = started.unit.pids[0];
		if (pid === undefined) throw new Error("the service has no pid");
		expect(started.unit.processStart).toBeUndefined();
		failing.now = false;
		failing.markless = false;
		await body(active.client, pid, realFromPid(pid)?.startMark, io, failing);
		// And the service stops through its pin.
		const stopped = await active.client.request({ op: "stop", unit: NAME, timeoutMs: 2_000 });
		expect(["exited", "failed"]).toContain(stopped.unit.state);
		await untilNotRunning(pid);
	} finally {
		io.writable = true;
		saveSpy.mockRestore();
		pinSpy.mockRestore();
		await active.client.request({ op: "shutdown" }).catch(() => undefined);
		active.client.close();
		await active.finished;
		process.title = previousTitle;
		await isolated.dispose();
	}
}

/** The mark the SQLite store holds for `NAME`, `null` for none. */
function persistedMark(): string | null {
	return readStoredUnits(daemonDbPath()).find(unit => unit.key === NAME)?.snapshot.processStart ?? null;
}

describe("daemon with a service whose mark could not be read at spawn", () => {
	for (const detached of [true, false]) {
		const kind = detached ? "detached" : "pipe";
		it(`reads the mark of its own ${kind} service at a later refresh`, async () => {
			await withMarklessDaemon(detached, async (client, _pid, mark) => {
				// The daemon still holds its child, which has not exited: the refresh reads
				// the mark, and the `list` replies once its write is done.
				expect((await snapshotOf(client)).processStart).toBe(mark ?? "no mark");
				expect(persistedMark()).toBe(mark ?? "no mark");
			});
		}, 20_000);

		it(`writes the mark of its own ${kind} service again after a write that failed`, async () => {
			await withMarklessDaemon(detached, async (client, _pid, mark, io) => {
				// The store refuses writes for one refresh, as a full or read-only disk does:
				// the mark is read into memory, while the failed write leaves disk unchanged.
				io.writable = false;
				expect((await snapshotOf(client)).processStart).toBe(mark ?? "no mark");
				expect(persistedMark()).toBeNull();
				// The first refresh after the store takes writes again writes it.
				io.writable = true;
				expect((await snapshotOf(client)).processStart).toBe(mark ?? "no mark");
				expect(persistedMark()).toBe(mark ?? "no mark");
			});
		}, 20_000);
	}
});

/**
 * The non-detached service of a previous daemon that died without stopping it, recorded as running
 * with the start mark `recordedStart` gives for it (its own, another process's, or none, as a
 * daemon from before marks wrote it): here a process of its own session that the test starts now,
 * recovered under a fresh daemon whose pin of it fails while `pinnable.now` is false (when the
 * daemon recovers, `pinnable.now` is `pinnableAtRecovery`). It sleeps past the test runner's bound.
 */
async function withRecoveredOrphan(
	recordedStart: (orphanMark: string) => string | undefined,
	pinnableAtRecovery: boolean,
	body: (daemon: DaemonFixture, orphan: Bun.Subprocess) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	const now = Date.now();
	const orphan = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000);"], {
		detached: true,
		stdio: ["ignore", "ignore", "ignore"],
	});
	const orphanMark = Process.fromPid(orphan.pid)?.startMark;
	if (orphanMark == null) throw new Error("the orphan cannot be pinned");
	const scope = { kind: "project" as const, dir: isolated.dir };
	const policy: UnitPolicy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" };
	const id = crypto.randomUUID();
	const store = DaemonStore.open(daemonDbPath());
	try {
		store.saveUnit({
			id,
			kind: "proc",
			scope,
			key: NAME,
			label: NAME,
			policy,
			proc: {
				application: process.execPath,
				args: ["-e", "setInterval(() => {}, 60_000);"],
				env: {},
				cwd: isolated.dir,
				pty: false,
			},
			snapshot: {
				id,
				kind: "proc",
				scope,
				key: NAME,
				label: NAME,
				generation: crypto.randomUUID(),
				state: "running",
				pids: [orphan.pid],
				processStart: recordedStart(orphanMark),
				createdAt: now,
				startedAt: now,
				restartCount: 0,
				outputBytes: 0,
				leases: 0,
				policy,
				supervised: true,
			},
			pid: orphan.pid,
			outputOffset: 0,
			completion: { capable: false },
			pendingCompletions: [],
		});
	} finally {
		store.close();
	}
	const { pinnable, spy } = spyOnPin(() => orphan.pid);
	pinnable.now = pinnableAtRecovery;
	const active = await startDaemon();
	try {
		await body({ client: active.client, pinnable }, orphan);
	} finally {
		spy.mockRestore();
		await active.client.request({ op: "shutdown" }).catch(() => undefined);
		active.client.close();
		await active.finished;
		orphan.kill("SIGKILL");
		process.title = previousTitle;
		await isolated.dispose();
	}
}

/** The snapshot of a reaped recovered record. */
const REAPED: { state: UnitSnapshot["state"]; pid: number | undefined } = {
	state: "exited",
	pid: undefined,
};

describe("daemon with a non-detached service of a previous daemon it cannot pin", () => {
	it("keeps the record, kills nothing by pid, and kills the service through the pin once it pins", async () => {
		await withRecoveredOrphan(
			own => own,
			false,
			async (daemon, orphan) => {
				// Recovery could not pin the process it must kill: the record stays, running, and
				// the process is neither reaped nor signalled.
				await expectRunningUnpinned(daemon, orphan.pid);
				expect(orphan.exitCode).toBeNull();
				// Once a refresh pins it, it is killed through the pin, and the record is reaped.
				daemon.pinnable.now = true;
				const reaped = await waitForExit(daemon.client);
				expect({ state: reaped.state, pid: reaped.pids.at(0) }).toEqual(REAPED);
				await orphan.exited;
				if (process.platform === "win32") expect(signalReaches(orphan.pid)).toBe(false);
				else expect(orphan.signalCode).toBe("SIGTERM");
			},
		);
	}, 20_000);

	it("keeps a recovered record with no mark, and kills nothing by its pid", async () => {
		// A daemon from before marks recorded no mark: whatever process holds the pid now is not
		// known to be the service, so recovery kills nothing; the record stays, running, until the
		// process at its pid is gone.
		await withRecoveredOrphan(
			() => undefined,
			true,
			async (daemon, orphan) => {
				for (let refresh = 0; refresh < 5; refresh++) {
					const unit = await snapshotOf(daemon.client);
					expect({ state: unit.state, pid: unit.pids[0], mark: unit.processStart }).toEqual({
						state: "running",
						pid: orphan.pid,
						mark: undefined,
					});
				}
				expect({ exitCode: orphan.exitCode, alive: signalReaches(orphan.pid) }).toEqual({
					exitCode: null,
					alive: true,
				});
				// Once the process at its pid ends, the record is reaped.
				orphan.kill("SIGKILL");
				await orphan.exited;
				const reaped = await waitForExit(daemon.client);
				expect({ state: reaped.state, pid: reaped.pids.at(0) }).toEqual(REAPED);
			},
		);
	}, 20_000);

	it("kills no process that took the pid after the recorded service", async () => {
		// The record names the start mark of another process (the test's own) than the one now
		// holding its pid, so that one reused the pid: the service is gone, and its record is
		// reaped without a kill, whether recovery pins the process or a later refresh does.
		const another = Process.fromPid(process.pid)?.startMark;
		if (another == null) throw new Error("the test process cannot be pinned");
		const outcomes: unknown[] = [];
		for (const pinnableAtRecovery of [true, false]) {
			await withRecoveredOrphan(
				() => another,
				pinnableAtRecovery,
				async (daemon, orphan) => {
					daemon.pinnable.now = true;
					const reaped = await snapshotOf(daemon.client);
					// A kill would end the test's own child, which Bun then reaps: signal 0 would
					// no longer reach it.
					outcomes.push({
						pinnableAtRecovery,
						record: { state: reaped.state, pid: reaped.pids[0] },
						alive: signalReaches(orphan.pid),
					});
				},
			);
		}
		expect(outcomes).toEqual([
			{ pinnableAtRecovery: true, record: REAPED, alive: true },
			{ pinnableAtRecovery: false, record: REAPED, alive: true },
		]);
	}, 20_000);
});

it("recovers its own pipe child's missing mark while an exit wait is pending without another request", async () => {
	await withMarklessDaemon(false, async (client, _pid, mark, _io, failing) => {
		const attempted = Promise.withResolvers<void>();
		failing.now = true;
		failing.onFailure = attempted.resolve;
		const controller = new AbortController();
		const waiting = client.request({ op: "wait", unit: NAME, for: "exit", timeoutMs: 60_000 }, controller.signal);
		void waiting.catch(() => undefined);
		try {
			await attempted.promise;
			failing.onFailure = undefined;
			failing.now = false;
			while (persistedMark() === null) await Bun.sleep(20);
			expect(mark).not.toBeNull();
			expect(mark).not.toBeUndefined();
			expect(persistedMark()).toBe(mark ?? "no mark");
		} finally {
			failing.now = false;
			failing.onFailure = undefined;
			controller.abort();
			await expect(waiting).rejects.toThrow(/abort|cancel/i);
		}
	});
}, 20_000);

it("retries an unpinned stop after the previous unpinned launch exited and was restarted", async () => {
	const realSpawn = children.spawnManagedChild;
	let child: children.LaunchedChild | undefined;
	const spawnSpy = spyOn(children, "spawnManagedChild").mockImplementation((spec, options) => {
		child = realSpawn(spec, options);
		return child;
	});
	try {
		await withMarklessDaemon(false, async (client, _pid, _mark, _io, failing) => {
			failing.now = true;
			try {
				const firstStop = await client.request({ op: "stop", unit: NAME, timeoutMs: 200 });
				expect(firstStop.unit.state).toBe("stopping");
				if (!child) throw new Error("the pipe child was not spawned");
				expect(child.write("exit\n")).toBe(true);
				expect((await waitForExit(client)).state).toBe("exited");

				// The restart's spawn pins (an unpinned pipe spawn is killed); only its stop cannot pin.
				failing.now = false;
				const restarted = await client.request({ op: "restart", unit: NAME });
				failing.now = true;
				const nextPid = restarted.unit.pids[0];
				if (nextPid === undefined) throw new Error("the restarted service has no pid");
				expect(restarted.unit.generation).not.toBe(firstStop.unit.generation);
				const secondStop = await client.request({ op: "stop", unit: NAME, timeoutMs: 200 });
				expect(secondStop.unit.state).toBe("stopping");
				expect(signalReaches(nextPid)).toBe(true);

				failing.now = false;
				const settled = await waitForExit(client);
				expect(["exited", "failed"]).toContain(settled.state);
				expect(settled.pids).toEqual([]);
				await untilNotRunning(nextPid);
			} finally {
				failing.now = false;
			}
		});
	} finally {
		spawnSpy.mockRestore();
	}
}, 20_000);
