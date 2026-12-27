// The unified daemon persists SQLite unit rows, not per-service JSON files.
// Fail its store-write boundary deterministically: chmod does not revoke an
// already-open SQLite WAL and does not reject writes as root. Reads still use
// the real on-disk database. Real timers exercise retry backoff across clock steps.
// Every spy belongs to the embedded daemon: reject a different scope holder
// before polling, and assert that shutdown leaves the single-instance lock free.
// Fake timers cannot drive the daemon's socket traffic or OS process exits.
import { expect, it, spyOn, vi } from "bun:test";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { probeDaemon } from "../../src/daemon/client";
import { daemonDbPath } from "../../src/daemon/paths";
import type { DaemonClient, UnitSnapshot } from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { DaemonStore, readStoredUnits, type StoredUnit } from "../../src/daemon/store";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const NAME = "persist-backoff";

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
		const other = holder !== undefined && holder !== process.pid ? Process.fromPid(holder) : null;
		try {
			if (holder !== undefined && holder !== process.pid) {
				await client?.request({ op: "shutdown" }).catch(() => undefined);
			}
		} finally {
			client?.close();
		}
		await waitFor(
			() => !daemonLockHeld() && other?.status() !== ProcessStatus.Running,
			`refused daemon's scope and process ${holder ?? "none"} to end`,
			5_000,
		);
		throw failure ?? new Error(`In-process daemon did not claim its scope: process ${holder ?? "none"} held it`);
	}, "in-process daemon to listen");
	return { client, finished };
}

async function expectOwnDaemon(): Promise<void> {
	// A hello checks ownership without refreshing units or retrying their writes.
	const client = await probeDaemon();
	try {
		const pid = client?.welcome.daemon.pid;
		if (pid !== process.pid) {
			throw new Error(
				`Daemon process ${pid ?? "none"}, not this test's (${process.pid}), owns the scope; its spies differ`,
			);
		}
	} finally {
		client?.close();
	}
}

/** The runner bounds the wait; a different daemon must not make a spy wait forever. */
async function untilOwnDaemon(done: () => boolean): Promise<void> {
	for (;;) {
		await expectOwnDaemon();
		if (done()) return;
		await Bun.sleep(20);
	}
}

/** Backoff measurements start at the failed write, not at its request's reply. */
async function failureHandled(warned: { failed: number }): Promise<void> {
	await waitFor(
		async () => {
			await expectOwnDaemon();
			return warned.failed > 0;
		},
		"daemon's failed-write warning",
		5_000,
	);
}

async function stateOf(client: DaemonClient): Promise<string | undefined> {
	await expectOwnDaemon();
	const { units } = await client.request({ op: "list" });
	return units.find(unit => unit.key === NAME)?.state;
}

function diskState(): string | undefined {
	return readStoredUnits(daemonDbPath()).find(unit => unit.key === NAME)?.snapshot.state;
}

interface Daemon {
	pid: number;
	mark: string | null | undefined;
}

async function startSleep(client: DaemonClient, projectDir: string, detached: boolean): Promise<Daemon> {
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
	if (pid === undefined) throw new Error("no service started");
	return { pid, mark: Process.fromPid(pid)?.startMark };
}

function killDaemon(daemon: Daemon | undefined, signal: NodeJS.Signals): boolean {
	if (daemon?.mark == null || Process.fromPid(daemon.pid)?.startMark !== daemon.mark) return false;
	process.kill(daemon.pid, signal);
	return true;
}

interface Fixture {
	client: DaemonClient;
	projectDir: string;
	io: { writable: boolean; writes: number };
	warned: { failed: number; again: number };
}

/** A real daemon; optionally recover a detached service whose old record has no mark. */
async function withDaemon(recovered: boolean, body: (fixture: Fixture) => Promise<void>): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	let daemon: Daemon | undefined;
	let active: { client: DaemonClient; finished: Promise<void> } | undefined;
	const io = { writable: true, writes: 0 };
	const warned = { failed: 0, again: 0 };
	try {
		try {
			active = await startDaemon();
			if (recovered) {
				daemon = await startSleep(active.client, isolated.dir, true);
				await active.client.request({ op: "shutdown" });
				active.client.close();
				await active.finished;
				expect(daemonLockHeld()).toBe(false);
				const store = DaemonStore.open(daemonDbPath());
				try {
					const unit = store.loadUnits().find(unit => unit.key === NAME);
					if (!unit) throw new Error("service record missing");
					delete unit.snapshot.processStart;
					store.saveUnit(unit);
				} finally {
					store.close();
				}
				active = await startDaemon();
			}
			const save = DaemonStore.prototype.saveUnit;
			spyOn(DaemonStore.prototype, "saveUnit").mockImplementation(function (this: DaemonStore, unit: StoredUnit) {
				if (unit.key === NAME) {
					io.writes++;
					if (!io.writable) throw new Error("attempt to write a readonly database");
				}
				save.call(this, unit);
			});
			spyOn(logger, "warn").mockImplementation(((message: string) => {
				if (message.startsWith("Failed to persist daemon unit")) warned.failed++;
				if (message.startsWith("Persisted daemon unit again")) warned.again++;
			}) as typeof logger.warn);
			await body({ client: active.client, projectDir: isolated.dir, io, warned });
		} finally {
			vi.restoreAllMocks();
			killDaemon(daemon, "SIGKILL");
			if (active) {
				await active.client.request({ op: "stop", unit: NAME, timeoutMs: 2_000 }).catch(() => undefined);
				await active.client.request({ op: "shutdown" }).catch(() => undefined);
				active.client.close();
				await active.finished;
			}
		}
		// A teardown assertion must not replace the test body's failure.
		expect(daemonLockHeld()).toBe(false);
	} finally {
		process.title = previousTitle;
		await isolated.dispose();
	}
}

it("backs off a write that keeps failing, warns once, and writes once the disk takes writes", async () => {
	await withDaemon(true, async ({ client, io, warned }) => {
		expect(await stateOf(client)).toBe("running");
		io.writable = false;
		const stopped = await client.request({ op: "stop", unit: NAME, timeoutMs: 300 });
		expect(stopped.unit.state).toBe("stopping");
		await failureHandled(warned);
		expect(warned).toEqual({ failed: 1, again: 0 });

		// No requests for 3 s: real retry timers must back off, not write at every poll.
		const idleFrom = io.writes;
		await Bun.sleep(3_000);
		const idleWrites = io.writes - idleFrom;
		expect({ atMostFive: idleWrites <= 5, idleWrites, warned: { ...warned } }).toEqual({
			atMostFive: true,
			idleWrites,
			warned: { failed: 1, again: 0 },
		});

		const requestFrom = io.writes;
		expect(await stateOf(client)).toBe("stopping");
		expect(io.writes - requestFrom).toBeGreaterThanOrEqual(1);
		expect(warned).toEqual({ failed: 1, again: 0 });

		io.writable = true;
		await untilOwnDaemon(() => diskState() === "stopping" && warned.again > 0);
		expect(warned).toEqual({ failed: 1, again: 1 });
	});
}, 30_000);

it("times the backoff on the monotonic clock: a backward step of the wall clock does not hold a retry", async () => {
	await withDaemon(true, async ({ client, io, warned }) => {
		expect(await stateOf(client)).toBe("running");
		io.writable = false;
		const stopped = await client.request({ op: "stop", unit: NAME, timeoutMs: 300 });
		await failureHandled(warned);
		expect(warned.failed).toBe(1);
		expect({ memory: stopped.unit.state, disk: diskState() }).toEqual({ memory: "stopping", disk: "running" });
		const realNow = Date.now.bind(Date);
		const clock = spyOn(Date, "now").mockImplementation(() => realNow() - 60_000);
		try {
			io.writable = true;
			const from = performance.now();
			while (diskState() !== "stopping" && performance.now() - from < 15_000) {
				await expectOwnDaemon();
				await Bun.sleep(20);
			}
			expect(diskState()).toBe("stopping");
		} finally {
			clock.mockRestore();
		}
	});
}, 45_000);

for (const detached of [false, true]) {
	it(`writes the exit of a ${detached ? "detached" : "pipe"} service again after its write failed`, async () => {
		await withDaemon(false, async ({ client, projectDir, io, warned }) => {
			let daemon: Daemon | undefined;
			try {
				daemon = await startSleep(client, projectDir, detached);
				io.writable = false;
				expect(killDaemon(daemon, "SIGTERM")).toBe(true);
				const waited = await client.request({ op: "wait", unit: NAME, for: "exit", timeoutMs: 10_000 });
				const settled: UnitSnapshot["state"] = waited.unit.state;
				expect({ timedOut: !waited.matched, settled: ["exited", "failed"].includes(settled) }).toEqual({
					timedOut: false,
					settled: true,
				});
				await failureHandled(warned);
				expect(warned.failed).toBe(1);
				expect(diskState()).toBe("running");
				io.writable = true;
				expect(await stateOf(client)).toBe(settled);
				expect(diskState()).toBe(settled);
			} finally {
				io.writable = true;
				killDaemon(daemon, "SIGKILL");
			}
		});
	}, 30_000);
}

for (const kind of ["exit", "ready", "logs"] as const) {
	it(`retries a pinned pipe unit's failed write during a pending ${kind} wait without another request`, async () => {
		await withDaemon(false, async ({ client, projectDir, io, warned }) => {
			const opened = await client.open({
				kind: "proc",
				scope: { kind: "project", dir: projectDir },
				key: NAME,
				proc: {
					application: process.execPath,
					args: ["-e", "setInterval(() => {}, 60_000);"],
					env: {},
					cwd: projectDir,
					pty: false,
					ready: { log: "never printed", timeoutMs: 60_000 },
				},
				policy: { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
				awaitReady: false,
			});
			expect(opened.unit.processStart).toBeTruthy();
			const controller = new AbortController();
			let waiting: Promise<unknown> | undefined;
			try {
				io.writable = false;
				await client.request({ op: "mode", unit: NAME, mode: "persist" });
				await failureHandled(warned);
				expect(warned.failed).toBe(1);
				const beforeWait = io.writes;
				waiting =
					kind === "logs"
						? client.request(
								{ op: "logs", unit: NAME, lines: 10, head: false, follow: true, timeoutMs: 60_000 },
								controller.signal,
							)
						: client.request({ op: "wait", unit: NAME, for: kind, timeoutMs: 60_000 }, controller.signal);
				let finished = false;
				void waiting.then(
					() => {
						finished = true;
					},
					() => {
						finished = true;
					},
				);
				await untilOwnDaemon(() => io.writes > beforeWait);
				const failedWrites = io.writes;
				io.writable = true;
				await untilOwnDaemon(() => warned.again > 0);
				expect(io.writes).toBeGreaterThan(failedWrites);
				expect(warned).toEqual({ failed: 1, again: 1 });
				expect(finished).toBe(false);
				controller.abort();
				await expect(waiting).rejects.toThrow(/abort|cancel/i);
			} finally {
				io.writable = true;
				controller.abort();
				await waiting?.catch(() => undefined);
			}
		});
	}, 30_000);
}
