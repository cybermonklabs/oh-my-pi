// Integration tests of UnitTable with real processes whose pin (`Process.fromPid`) fails
// (as with no descriptor left) or whose kernel start mark is missing/unreadable/mismatched:
// an unpinnable live process is never taken for gone and never killed by its bare pid.
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { Process } from "@oh-my-pi/pi-natives";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { daemonDbPath } from "../../src/daemon/paths";
import { GLOBAL_SCOPE, type UnitSnapshot } from "../../src/daemon/protocol";
import { DaemonStore, readStoredUnits, type StoredUnit } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { IsolatedDaemon, marklessPin } from "../fixtures/daemon-harness";

const KEY = "unpinnable";
const REF = { kind: "proc", scope: GLOBAL_SCOPE, key: KEY };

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

/** A served `list`: the server refreshes every unit (pins, marks, pending kills) before it lists. */
async function snapshotOf(table: UnitTable): Promise<UnitSnapshot> {
	await table.refresh();
	const listed = table.list({ op: "list", kind: "proc", scope: GLOBAL_SCOPE });
	const unit = listed.units.find(entry => entry.key === KEY);
	if (!unit) throw new Error(`unit ${KEY} not listed`);
	return unit;
}

async function waitForExit(table: UnitTable): Promise<UnitSnapshot> {
	const waited = await table.wait({ op: "wait", unit: REF, for: "exit", timeoutMs: 5_000 });
	expect(waited.matched).toBe(true);
	return snapshotOf(table);
}

function signalReaches(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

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
		return new Proxy(real, {
			get(target, key) {
				if (key === "startMark") return null;
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	});
	return { pinnable, spy };
}

interface Harness {
	table: UnitTable;
	pinnable: { now: boolean; failures: number; markless: boolean };
}

async function untilNotRunning(pid: number): Promise<void> {
	while (Process.fromPid(pid)?.status() === "running") await Bun.sleep(20);
}

async function withRecoveredDetachedUnit(
	unpinnableFrom: "recovery" | "refresh",
	body: (harness: Harness, pid: number) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const projectDir = path.join(isolated.dir, "project");
	await fs.mkdir(projectDir);
	const dbPath = daemonDbPath();
	let pid: number | undefined;
	{
		const store = DaemonStore.open(dbPath);
		const table = await startTable(store);
		try {
			const opened = await table.open(makeConnection(), {
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: KEY,
				proc: {
					application: process.execPath,
					args: ["-e", 'Bun.serve({ port: 0, fetch() { return new Response("ok"); } })'],
					env: {},
					cwd: projectDir,
					pty: false,
				},
				policy: { hold: "detached", idleMs: 0, onIdle: "stop", restart: "no", survive: "detached" },
				lease: false,
				awaitReady: false,
			});
			pid = opened.unit.pids[0];
			if (pid === undefined) throw new Error("detached unit has no pid");
			isolated.track(pid);
		} finally {
			await table.shutdown();
			store.close();
		}
	}

	const unitPid = pid;
	const { pinnable, spy } = spyOnPin(() => unitPid);
	pinnable.now = unpinnableFrom !== "recovery";
	const store = DaemonStore.open(dbPath);
	const table = await startTable(store);
	try {
		const recovered = await snapshotOf(table);
		expect({ state: recovered.state, pid: recovered.pids[0] }).toEqual({ state: "running", pid: unitPid });
		pinnable.now = false;
		await body({ table, pinnable }, unitPid);
	} finally {
		spy.mockRestore();
		await table.stop({ op: "stop", unit: REF, timeoutMs: 2_000 }).catch(() => undefined);
		await table.shutdown();
		store.close();
		const processRef = Process.fromPid(unitPid);
		if (processRef?.status() === "running") {
			await processRef.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 }).catch(() => undefined);
		}
		await isolated.dispose();
	}
}

async function expectRunningUnpinned(
	{ table, pinnable }: Harness,
	pid: number,
	state: UnitSnapshot["state"] = "running",
): Promise<void> {
	const failuresBefore = pinnable.failures;
	for (let refresh = 0; refresh < 5; refresh++) {
		const unit = await snapshotOf(table);
		expect({ state: unit.state, pid: unit.pids[0] }).toEqual({ state, pid });
		expect(signalReaches(pid)).toBe(true);
	}
	expect(pinnable.failures - failuresBefore).toBeGreaterThanOrEqual(5);
}

async function expectRunningUntilKilled(harness: Harness, pid: number): Promise<void> {
	await expectRunningUnpinned(harness, pid);
	process.kill(pid, "SIGKILL");
	expect(["exited", "failed"]).toContain((await waitForExit(harness.table)).state);
}

function persistedMark(dbPath: string): string | null {
	return readStoredUnits(dbPath).find(unit => unit.key === KEY)?.snapshot.processStart ?? null;
}

describe("daemon unit table with a detached unit it cannot pin", () => {
	it("recovers a detached unit that cannot be pinned but still runs", async () => {
		await withRecoveredDetachedUnit("recovery", expectRunningUntilKilled);
	}, 20_000);

	it("keeps a recovered detached unit running when it can no longer be pinned", async () => {
		await withRecoveredDetachedUnit("refresh", expectRunningUntilKilled);
	}, 20_000);

	it("stops a detached unit it cannot pin through a later pin, never by its pid", async () => {
		await withRecoveredDetachedUnit("refresh", async (harness, pid) => {
			await harness.table.stop({ op: "stop", unit: REF, timeoutMs: 200 });
			await expectRunningUnpinned(harness, pid, "stopping");
			harness.pinnable.now = true;
			const settled = await waitForExit(harness.table);
			expect({ state: settled.state, pid: settled.pids.at(0) }).toEqual({ state: "exited", pid: undefined });
			await untilNotRunning(pid);
		});
	}, 20_000);

	it("stops a detached unit whose mark cannot be read through a later pin, never taking it for gone", async () => {
		await withRecoveredDetachedUnit("refresh", async (harness, pid) => {
			harness.pinnable.now = true;
			harness.pinnable.markless = true;
			await harness.table.stop({ op: "stop", unit: REF, timeoutMs: 200 });
			await expectRunningUnpinned(harness, pid, "stopping");
			harness.pinnable.markless = false;
			const settled = await waitForExit(harness.table);
			expect({ state: settled.state, pid: settled.pids.at(0) }).toEqual({ state: "exited", pid: undefined });
			await untilNotRunning(pid);
		});
	}, 20_000);
});

async function withMarklessUnit(
	detached: boolean,
	body: (
		table: UnitTable,
		store: DaemonStore,
		pid: number,
		mark: string | null | undefined,
		dbPath: string,
		failing: { now: boolean; onFailure?: () => void; beforeReap?: (pid: number) => Promise<void> },
	) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const projectDir = path.join(isolated.dir, "project");
	await fs.mkdir(projectDir);
	const dbPath = daemonDbPath();
	const realFromPid = Process.fromPid.bind(Process);
	// While `failing.now`, every pin but the test's own fails (as with no descriptor left); a pipe unit,
	// which the daemon kills when it cannot pin it at spawn, is pinned there without a readable mark.
	const failing: {
		now: boolean;
		markless: boolean;
		onFailure?: () => void;
		beforeReap?: (pid: number) => Promise<void>;
	} = { now: true, markless: !detached };
	const spy = spyOn(Process, "fromPid").mockImplementation(candidate => {
		if (!failing.now || candidate === process.pid) return realFromPid(candidate);
		failing.onFailure?.();
		const real = failing.markless ? realFromPid(candidate) : null;
		return real && marklessPin(real);
	});
	// A killed leader's reap lags its exit, as on a busy host: a unit that reads exited before the
	// reap leaves its leader's PID still taking signals.
	const realReap = natives.reapChild;
	const reapSpy = spyOn(natives, "reapChild").mockImplementation(async pid => {
		if (failing.beforeReap) await failing.beforeReap(pid);
		else await Bun.sleep(50);
		return realReap(pid);
	});
	const store = DaemonStore.open(dbPath);
	const table = await startTable(store);
	try {
		const opened = await table.open(makeConnection(), {
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: KEY,
			proc: {
				application: process.execPath,
				args: ["-e", "setInterval(() => {}, 60_000);"],
				env: {},
				cwd: projectDir,
				pty: false,
			},
			policy: detached
				? { hold: "detached", idleMs: 0, onIdle: "stop", restart: "no", survive: "detached" }
				: { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
			lease: false,
			awaitReady: false,
		});
		const pid = opened.unit.pids[0];
		if (pid === undefined) throw new Error("unit has no pid");
		// `track` opens the process now, and the spy refuses every other pid while `failing` is on; nothing
		// else runs between these synchronous lines.
		failing.now = false;
		isolated.track(pid);
		failing.now = true;
		expect(persistedMark(dbPath)).toBeNull();
		failing.now = false;
		failing.markless = false;
		await body(table, store, pid, realFromPid(pid)?.startMark, dbPath, failing);
		const stopped = await table.stop({ op: "stop", unit: REF, timeoutMs: 2_000 });
		expect(["exited", "failed"]).toContain(stopped.unit.state);
		await untilNotRunning(pid);
	} finally {
		spy.mockRestore();
		reapSpy.mockRestore();
		await table.shutdown();
		store.close();
		await isolated.dispose();
	}
}

describe("daemon unit table with a unit whose mark could not be read at spawn", () => {
	for (const detached of [true, false]) {
		const kind = detached ? "detached" : "pipe";
		it(`reads the mark of its own ${kind} unit at a later refresh`, async () => {
			await withMarklessUnit(detached, async (table, _store, _pid, mark, dbPath) => {
				await snapshotOf(table);
				expect(persistedMark(dbPath)).toBe(mark ?? "no mark");
			});
		}, 20_000);

		it(`writes the mark of its own ${kind} unit again after a write that failed`, async () => {
			await withMarklessUnit(detached, async (table, store, _pid, mark, dbPath) => {
				const realSave = store.saveUnit.bind(store);
				let refuse = true;
				const saveSpy = spyOn(store, "saveUnit").mockImplementation((unit: StoredUnit) => {
					if (refuse && unit.key === KEY) throw new Error("EROFS: read-only file system");
					return realSave(unit);
				});
				try {
					await snapshotOf(table);
					expect(persistedMark(dbPath)).toBeNull();
					refuse = false;
					await snapshotOf(table);
					expect(persistedMark(dbPath)).toBe(mark ?? "no mark");
				} finally {
					saveSpy.mockRestore();
				}
			});
		}, 20_000);
	}
});

async function withRecoveredOrphan(
	recordedStart: (orphanMark: string) => string | undefined,
	pinnableAtRecovery: boolean,
	body: (harness: Harness, orphan: Bun.Subprocess) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const projectDir = path.join(isolated.dir, "project");
	await fs.mkdir(projectDir);
	const dbPath = daemonDbPath();
	const now = Date.now();
	const orphan = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000);"], {
		detached: true,
		stdio: ["ignore", "ignore", "ignore"],
	});
	isolated.track(orphan.pid);
	const orphanMark = Process.fromPid(orphan.pid)?.startMark;
	if (orphanMark == null) throw new Error("the orphan cannot be pinned");
	{
		const seedStore = DaemonStore.open(dbPath);
		const policy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" } as const;
		seedStore.saveUnit({
			id: KEY,
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: KEY,
			label: KEY,
			policy,
			proc: {
				application: process.execPath,
				args: ["-e", "setInterval(() => {}, 60_000);"],
				env: {},
				cwd: projectDir,
				pty: false,
			},
			snapshot: {
				id: KEY,
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: KEY,
				label: KEY,
				generation: "gen-1",
				state: "running",
				pids: [orphan.pid],
				createdAt: now,
				startedAt: now,
				restartCount: 0,
				outputBytes: 0,
				leases: 0,
				policy,
				supervised: true,
				processStart: recordedStart(orphanMark),
			},
			pid: orphan.pid,
			outputOffset: 0,
			completion: { capable: false },
			pendingCompletions: [],
		});
		seedStore.close();
	}

	const { pinnable, spy } = spyOnPin(() => orphan.pid);
	pinnable.now = pinnableAtRecovery;
	const store = DaemonStore.open(dbPath);
	const table = await startTable(store);
	try {
		await body({ table, pinnable }, orphan);
	} finally {
		spy.mockRestore();
		await table.shutdown();
		store.close();
		orphan.kill("SIGKILL");
		await isolated.dispose();
	}
}

const REAPED: { state: UnitSnapshot["state"]; pid: number | undefined } = {
	state: "exited",
	pid: undefined,
};

describe("daemon unit table with a non-detached orphan it cannot pin", () => {
	it("keeps the record, kills nothing by pid, and kills the orphan through the pin once it pins", async () => {
		await withRecoveredOrphan(
			own => own,
			false,
			async (harness, orphan) => {
				await expectRunningUnpinned(harness, orphan.pid);
				expect(orphan.exitCode).toBeNull();
				harness.pinnable.now = true;
				const reaped = await waitForExit(harness.table);
				expect({ state: reaped.state, pid: reaped.pids.at(0) }).toEqual(REAPED);
				await orphan.exited;
				if (process.platform === "win32") expect(signalReaches(orphan.pid)).toBe(false);
				else expect(orphan.signalCode).toBe("SIGTERM");
			},
		);
	}, 20_000);

	it("keeps a recovered record with no mark, and kills nothing by its pid", async () => {
		await withRecoveredOrphan(
			() => undefined,
			true,
			async (harness, orphan) => {
				for (let refresh = 0; refresh < 5; refresh++) {
					const unit = await snapshotOf(harness.table);
					expect({ state: unit.state, pid: unit.pids[0] }).toEqual({ state: "running", pid: orphan.pid });
				}
				expect({ exitCode: orphan.exitCode, alive: signalReaches(orphan.pid) }).toEqual({
					exitCode: null,
					alive: true,
				});
				orphan.kill("SIGKILL");
				await orphan.exited;
				const reaped = await waitForExit(harness.table);
				expect({ state: reaped.state, pid: reaped.pids.at(0) }).toEqual(REAPED);
			},
		);
	}, 20_000);

	it("kills no process that took the pid after the recorded unit", async () => {
		const another = Process.fromPid(process.pid)?.startMark;
		if (another == null) throw new Error("the test process cannot be pinned");
		const outcomes: unknown[] = [];
		for (const pinnableAtRecovery of [true, false]) {
			await withRecoveredOrphan(
				() => another,
				pinnableAtRecovery,
				async (harness, orphan) => {
					harness.pinnable.now = true;
					const reaped = await snapshotOf(harness.table);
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
	await withMarklessUnit(false, async (table, _store, _pid, mark, dbPath, failing) => {
		const attempted = Promise.withResolvers<void>();
		failing.now = true;
		failing.onFailure = attempted.resolve;
		const controller = new AbortController();
		const waiting = table.wait({ op: "wait", unit: REF, for: "exit", timeoutMs: 60_000 }, controller.signal);
		void waiting.catch(() => undefined);
		try {
			await attempted.promise;
			failing.onFailure = undefined;
			failing.now = false;
			while (persistedMark(dbPath) === null) await Bun.sleep(20);
			expect(mark).not.toBeNull();
			expect(mark).not.toBeUndefined();
			expect(persistedMark(dbPath)).toBe(mark ?? "no mark");
		} finally {
			failing.now = false;
			failing.onFailure = undefined;
			controller.abort();
			await expect(waiting).rejects.toThrow(/cancel/i);
		}
	});
}, 20_000);

it("can stop a restarted unit after an earlier unpinned stop ended by the child's own exit", async () => {
	await withMarklessUnit(false, async (table, _store, pid, _mark, _dbPath, failing) => {
		failing.now = true;
		const firstStop = await table.stop({ op: "stop", unit: REF, timeoutMs: 0 });
		expect(firstStop.unit.state).toBe("stopping");
		process.kill(pid, "SIGTERM");
		await waitForExit(table);

		// The restart's spawn pins (an unpinned pipe spawn is killed); only its stop cannot pin.
		failing.now = false;
		const restarted = await table.restart({ op: "restart", unit: REF });
		failing.now = true;
		const nextPid = restarted.unit.pids[0];
		if (nextPid === undefined) throw new Error("restarted unit has no pid");
		expect(signalReaches(nextPid)).toBe(true);
		const secondStop = await table.stop({ op: "stop", unit: REF, timeoutMs: 0 });
		expect(secondStop.unit.state).toBe("stopping");
		failing.now = false;
		const stopped = await waitForExit(table);
		expect(stopped.pids).toEqual([]);
		expect(signalReaches(nextPid)).toBe(false);
	});
}, 20_000);

it.skipIf(process.platform !== "linux")(
	"keeps the initiating stop and its stored row stopping until the pipe leader is reaped",
	async () => {
		await withMarklessUnit(false, async (table, store, pid, _mark, _dbPath, failing) => {
			const reapEntered = Promise.withResolvers<void>();
			const allowReap = Promise.withResolvers<void>();
			const stopPublished = Promise.withResolvers<void>();
			const save = store.saveUnit.bind(store);
			const writes = spyOn(store, "saveUnit").mockImplementation(row => {
				save(row);
				if (row.key === KEY && row.snapshot.state === "stopping") stopPublished.resolve();
			});
			failing.beforeReap = async candidate => {
				if (candidate !== pid) return;
				reapEntered.resolve();
				await allowReap.promise;
			};
			failing.now = true;
			const stopping = table.stop({ op: "stop", unit: REF, timeoutMs: 0 });
			try {
				await withTimeout(stopPublished.promise, 5_000, "the stop never reached SQLite");
				failing.now = false;
				await withTimeout(reapEntered.promise, 5_000, "the pipe leader never reached native reap");
				const result = await stopping;
				const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
				expect(stat[stat.lastIndexOf(")") + 2]).toBe("Z");
				expect(signalReaches(pid)).toBe(true);
				expect({
					stopped: result.unit,
					stored: store.loadUnits().find(row => row.key === KEY)?.snapshot,
				}).toMatchObject({
					stopped: { state: "stopping", pids: [pid] },
					stored: { state: "stopping", pids: [pid] },
				});
			} finally {
				writes.mockRestore();
				failing.now = false;
				failing.beforeReap = undefined;
				allowReap.resolve();
				await stopping;
			}
			expect(await waitForExit(table)).toMatchObject({ state: "exited", pids: [] });
			expect(signalReaches(pid)).toBe(false);
		});
	},
	20_000,
);

it("refuses to restart a live unpinnable generation and completes its pending stop after pin recovery", async () => {
	await withMarklessUnit(false, async (table, _store, pid, _mark, _dbPath, failing) => {
		failing.now = true;
		const before = await snapshotOf(table);
		await expect(table.restart({ op: "restart", unit: REF })).rejects.toThrow(`Service ${KEY} did not stop`);
		const after = await snapshotOf(table);
		expect(after.state).toBe("stopping");
		expect(after.generation).toBe(before.generation);
		expect(after.pids).toEqual([pid]);
		expect(signalReaches(pid)).toBe(true);

		failing.now = false;
		const stopped = await waitForExit(table);
		expect(stopped.generation).toBe(before.generation);
		expect(stopped.pids).toEqual([]);
		expect(signalReaches(pid)).toBe(false);
	});
}, 20_000);

it("refuses detached mode without changing a live unpinnable launch and still completes its pending stop", async () => {
	await withMarklessUnit(false, async (table, _store, pid, _mark, dbPath, failing) => {
		failing.now = true;
		const before = await table.describe({ op: "describe", unit: REF });
		await expect(table.mode({ op: "mode", unit: REF, mode: "detached" })).rejects.toThrow(
			`Service ${KEY} did not stop`,
		);
		const after = await table.describe({ op: "describe", unit: REF });
		expect(after.proc).toEqual(before.proc);
		expect(after.unit.policy).toEqual(before.unit.policy);
		expect(after.unit).toMatchObject({ state: "stopping", generation: before.unit.generation, pids: [pid] });
		expect(readStoredUnits(dbPath).find(unit => unit.key === KEY)).toMatchObject({
			proc: before.proc,
			policy: before.unit.policy,
			pid,
			snapshot: { state: "stopping", generation: before.unit.generation, pids: [pid] },
		});
		expect(persistedMark(dbPath)).toBeNull();
		expect(signalReaches(pid)).toBe(true);

		failing.now = false;
		const stopped = await waitForExit(table);
		expect(stopped.generation).toBe(before.unit.generation);
		expect(stopped.policy).toEqual(before.unit.policy);
		expect(stopped.exitReason).toBe("restarting");
		expect(stopped.pids).toEqual([]);
		expect(signalReaches(pid)).toBe(false);
	});
}, 20_000);
