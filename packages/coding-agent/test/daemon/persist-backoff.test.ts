// Integration tests of UnitTable persistence retries when the SQLite store refuses writes
// (e.g., full or read-only disk): failed writes back off exponentially on the monotonic clock,
// warn once on failure and once on recovery, retry immediately on requests, and persist settled
// exits once writes succeed again.
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { daemonDbPath } from "../../src/daemon/paths";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { DaemonStore, readStoredUnits, type StoredUnit } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

const KEY = "persist-backoff";

function makeConnection(): UnitConnection {
	return { client: { connectionId: crypto.randomUUID(), pid: process.pid, build: "" }, closed: false, send() {} };
}

async function startTable(store: DaemonStore) {
	const table = new UnitTable({
		store,
		modules: [],
		resumed: false,
		leaseGraceMs: 5_000,
		onLivenessChange() {},
	});
	await table.start();
	return table;
}

async function stateOf(table: UnitTable): Promise<string | undefined> {
	const listed = await table.list({ op: "list", kind: "proc", scope: GLOBAL_SCOPE });
	return listed.units.find(unit => unit.key === KEY)?.state;
}

function diskState(dbPath: string): string | undefined {
	return readStoredUnits(dbPath).find(unit => unit.key === KEY)?.snapshot.state;
}

interface ChildRef {
	pid: number;
	mark: string | null | undefined;
}

async function startSleep(table: UnitTable, cwd: string, detached: boolean): Promise<ChildRef> {
	const opened = await table.open(makeConnection(), {
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key: KEY,
		proc: {
			application: "sleep",
			args: ["600"],
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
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
	if (pid === undefined) throw new Error("no unit started");
	return { pid, mark: Process.fromPid(pid)?.startMark };
}

/** A detached unit persisted by an earlier daemon without a start mark (unpinnable on recovery). */
async function recordUnpinnable(cwd: string, dbPath: string): Promise<ChildRef> {
	const store = DaemonStore.open(dbPath);
	const table = await startTable(store);
	let child: ChildRef;
	try {
		child = await startSleep(table, cwd, true);
	} finally {
		await table.shutdown();
	}
	const stored = store.loadUnits().find(unit => unit.key === KEY);
	if (!stored) throw new Error("expected persisted unit");
	store.saveUnit({ ...stored, pidStartMark: undefined });
	store.close();
	return child;
}

function killChild(child: ChildRef | undefined, signal: NodeJS.Signals): boolean {
	if (child?.mark == null || Process.fromPid(child.pid)?.startMark !== child.mark) return false;
	process.kill(child.pid, signal);
	return true;
}

function countWarnings(): { warned: { failed: number; again: number }; restore(): void } {
	const warned = { failed: 0, again: 0 };
	const spy = spyOn(logger, "warn").mockImplementation(((message: string) => {
		if (message.startsWith("Failed to persist daemon unit")) warned.failed++;
		if (message.startsWith("Persisted daemon unit again")) warned.again++;
	}) as typeof logger.warn);
	return { warned, restore: () => spy.mockRestore() };
}

function interceptSaves(store: DaemonStore) {
	const realSave = store.saveUnit.bind(store);
	const state = { failing: false, calls: 0 };
	const spy = spyOn(store, "saveUnit").mockImplementation((unit: StoredUnit) => {
		if (unit.key === KEY) state.calls++;
		if (state.failing && unit.key === KEY) throw new Error("ENOSPC: no space left on device");
		return realSave(unit);
	});
	return { state, restore: () => spy.mockRestore() };
}

describe.skipIf(process.platform === "win32")("daemon unit persistence retry and backoff", () => {
	it("backs off a write that keeps failing, warns once, and writes once the store takes writes", async () => {
		const harness = await IsolatedDaemon.create();
		const projectDir = path.join(harness.dir, "project");
		await fs.mkdir(projectDir);
		const dbPath = daemonDbPath();
		let child: ChildRef | undefined;
		try {
			child = await recordUnpinnable(projectDir, dbPath);
			harness.track(child.pid);
			const store = DaemonStore.open(dbPath);
			const table = await startTable(store);
			const saves = interceptSaves(store);
			const { warned, restore: restoreWarnings } = countWarnings();
			try {
				expect(await stateOf(table)).toBe("running");
				saves.state.failing = true;
				const stopped = await table.stop({
					op: "stop",
					unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
					timeoutMs: 300,
				});
				expect(stopped.unit.state).toBe("stopping");
				expect(warned).toEqual({ failed: 1, again: 0 });

				// 3 s with no request while the monitor polls every 250 ms: exponential backoff caps
				// retries at <= 5 and logs no further warnings.
				const idleFrom = saves.state.calls;
				await Bun.sleep(3_000);
				const idleWrites = saves.state.calls - idleFrom;
				expect({ atMostFive: idleWrites <= 5, idleWrites, warned: { ...warned } }).toEqual({
					atMostFive: true,
					idleWrites,
					warned: { failed: 1, again: 0 },
				});

				// A request retries immediately regardless of backoff.
				const requestFrom = saves.state.calls;
				expect(await stateOf(table)).toBe("stopping");
				expect(saves.state.calls - requestFrom).toBeGreaterThanOrEqual(1);
				expect(warned).toEqual({ failed: 1, again: 0 });

				// Once writes succeed again, a poll persists the record and warns recovery once.
				saves.state.failing = false;
				while (diskState(dbPath) !== "stopping") await Bun.sleep(20);
				while (warned.again === 0) await Bun.sleep(20);
				expect(warned).toEqual({ failed: 1, again: 1 });
			} finally {
				saves.restore();
				restoreWarnings();
				await table.shutdown();
				store.close();
			}
		} finally {
			killChild(child, "SIGKILL");
			await harness.dispose();
		}
	}, 30_000);

	it("times the backoff on the monotonic clock: a backward step of the wall clock does not hold a poll's retry", async () => {
		const harness = await IsolatedDaemon.create();
		const projectDir = path.join(harness.dir, "project");
		await fs.mkdir(projectDir);
		const dbPath = daemonDbPath();
		let child: ChildRef | undefined;
		try {
			child = await recordUnpinnable(projectDir, dbPath);
			harness.track(child.pid);
			const store = DaemonStore.open(dbPath);
			const table = await startTable(store);
			const saves = interceptSaves(store);
			const realNow = Date.now.bind(Date);
			let clockSpy: { mockRestore(): void } | undefined;
			const { restore: restoreWarnings } = countWarnings();
			try {
				expect(await stateOf(table)).toBe("running");
				saves.state.failing = true;
				const stopped = await table.stop({
					op: "stop",
					unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
					timeoutMs: 300,
				});
				expect({ memory: stopped.unit.state, disk: diskState(dbPath) }).toEqual({
					memory: "stopping",
					disk: "running",
				});
				// Wall clock steps back 60 s, then writes succeed again.
				clockSpy = spyOn(Date, "now").mockImplementation(() => realNow() - 60_000);
				saves.state.failing = false;
				const from = performance.now();
				while (diskState(dbPath) !== "stopping" && performance.now() - from < 15_000) {
					await Bun.sleep(20);
				}
				expect(diskState(dbPath)).toBe("stopping");
			} finally {
				clockSpy?.mockRestore();
				saves.restore();
				restoreWarnings();
				await table.shutdown();
				store.close();
			}
		} finally {
			killChild(child, "SIGKILL");
			await harness.dispose();
		}
	}, 45_000);

	for (const detached of [false, true]) {
		it(`writes the exit of a ${detached ? "detached" : "pipe"} unit again after its write failed`, async () => {
			const harness = await IsolatedDaemon.create();
			const projectDir = path.join(harness.dir, "project");
			await fs.mkdir(projectDir);
			const dbPath = daemonDbPath();
			const store = DaemonStore.open(dbPath);
			const table = await startTable(store);
			const saves = interceptSaves(store);
			const { restore: restoreWarnings } = countWarnings();
			let child: ChildRef | undefined;
			try {
				child = await startSleep(table, projectDir, detached);
				harness.track(child.pid);
				saves.state.failing = true;
				expect(killChild(child, "SIGTERM")).toBe(true);
				const waited = await table.wait({
					op: "wait",
					unit: { kind: "proc", scope: GLOBAL_SCOPE, key: KEY },
					for: "exit",
					timeoutMs: 10_000,
				});
				const settled = waited.unit.state;
				expect({ matched: waited.matched, settled: ["exited", "failed"].includes(settled) }).toEqual({
					matched: true,
					settled: true,
				});
				expect(diskState(dbPath)).toBe("running");
				// Once writes succeed again, a `list` request writes the settled state.
				saves.state.failing = false;
				expect(await stateOf(table)).toBe(settled);
				expect(diskState(dbPath)).toBe(settled);
			} finally {
				saves.restore();
				restoreWarnings();
				await table.shutdown();
				store.close();
				killChild(child, "SIGKILL");
				await harness.dispose();
			}
		}, 30_000);
	}
});
