/**
 * The daemon signals a unit's process only with proof that the pid still names the process the unit started: the pid
 * and the start mark recorded with it. A pid whose start could not be read when it was launched (no free descriptor)
 * proves nothing, and neither does a pid the daemon cannot read now: such a process is neither signalled nor reported
 * as exited. A unit row whose write failed (a full disk) is written again once the store takes writes, so a restarted
 * daemon does not read a stale row.
 *
 * A missing descriptor is injected as the natives report it (`Process.fromPid` cannot pin any process), and a full disk
 * as a store write that throws. A process of the test's own (`sleep`, in its own session) stands for an unrelated
 * process that took a unit's pid.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { DAEMON_DIR_ENV, GLOBAL_SCOPE, type OpenRequest, type UnitPolicy } from "../../src/daemon/protocol";
import { DaemonStore, type StoredUnit } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";

const KEY = "proof";
const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function connection(): UnitConnection {
	return { client: { connectionId: crypto.randomUUID(), pid: 0, build: "" }, closed: false, send() {} };
}

/** A private directory that also holds the unit logs, so nothing lands in the user's daemon directory. */
function scratch(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-unit-proof-"));
	const previous = process.env[DAEMON_DIR_ENV];
	process.env[DAEMON_DIR_ENV] = dir;
	cleanups.push(
		() => (previous === undefined ? delete process.env[DAEMON_DIR_ENV] : (process.env[DAEMON_DIR_ENV] = previous)),
		() => fs.rmSync(dir, { recursive: true, force: true }),
	);
	return dir;
}

/** A unit table over a store of its own; `rows` are what a daemon that crashed left in its store. */
async function startTable(dir: string, rows: StoredUnit[] = []) {
	const store = DaemonStore.open(path.join(fs.mkdtempSync(path.join(dir, "store-")), "daemon.db"));
	for (const row of rows) store.saveUnit(row);
	const table = new UnitTable({ store, modules: [], resumed: false, leaseGraceMs: 60_000, onLivenessChange() {} });
	cleanups.push(
		() => store.close(),
		() => table.shutdown(),
	);
	await table.start();
	return { table, store };
}

/** A pin on a live process, ended at cleanup whatever the test did to it. */
function pin(pid: number | undefined): Process {
	const ref = pid === undefined ? null : Process.fromPid(pid);
	if (!ref) throw new Error(`no live process ${pid}`);
	cleanups.push(() => ref.terminate({ group: true, gracefulMs: -1, timeoutMs: 2_000 }).catch(() => undefined));
	expect(ref.status()).toBe(ProcessStatus.Running);
	return ref;
}

/** An unrelated process of the test's own, in its own session. */
function stranger(): Process {
	const child = Bun.spawn(["/bin/sleep", "600"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
	return pin(child.pid);
}

function request(dir: string, policy: Partial<UnitPolicy>): OpenRequest {
	return {
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key: KEY,
		lease: false,
		proc: { application: "/bin/sleep", args: ["600"], env: {}, cwd: dir, pty: false },
		policy,
	};
}

async function openSleeper(table: UnitTable, dir: string, policy: Partial<UnitPolicy>) {
	const opened = await table.open(connection(), request(dir, policy));
	return { unit: opened.unit, ref: pin(opened.unit.pids[0]) };
}

/** What the natives answer while the daemon has no free descriptor: `Process.fromPid` can pin no process. */
function noDescriptor() {
	const spy = spyOn(Process, "fromPid").mockReturnValue(null);
	cleanups.push(() => spy.mockRestore());
	return spy;
}

/** SQLite's answer on a full disk, for every unit write that `fails` picks, until `heal`. */
function fullDisk(store: DaemonStore, fails: (unit: StoredUnit) => boolean = () => true) {
	let full = true;
	const save = store.saveUnit.bind(store);
	const spy = spyOn(store, "saveUnit").mockImplementation(unit => {
		if (full && fails(unit)) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
		save(unit);
	});
	cleanups.push(() => spy.mockRestore());
	return {
		spy,
		heal() {
			full = false;
		},
	};
}

function stored(store: DaemonStore): StoredUnit | undefined {
	return store.loadUnits().find(unit => unit.key === KEY);
}

function listed(table: UnitTable) {
	const unit = table.list({ op: "list" }).units.find(candidate => candidate.key === KEY);
	if (!unit) throw new Error(`${KEY} is not listed`);
	return unit;
}

/** `read` again until `done` accepts its value or `timeoutMs` passes; the last value either way. */
async function settled<T>(read: () => T, done: (value: T) => boolean, timeoutMs: number): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let value = read();
	while (!done(value) && Date.now() < deadline) {
		await Bun.sleep(50);
		value = read();
	}
	return value;
}

it("signals no process that took the pid of a unit whose start could not be read, after a daemon restart", async () => {
	const dir = scratch();
	const previous = await startTable(dir);
	// The unit starts while no descriptor is free, so its start could not be read.
	const blind = noDescriptor();
	const opened = await previous.table.open(connection(), request(dir, { hold: "persist", survive: "none" }));
	blind.mockRestore();
	pin(opened.unit.pids[0]);
	const row = stored(previous.store);
	if (!row) throw new Error(`${KEY} was not stored`);
	// The daemon crashed, the unit's process ended with it, and an unrelated process now has that pid.
	const other = stranger();
	const successor = await startTable(dir, [
		{ ...row, pid: other.pid, snapshot: { ...row.snapshot, pids: [other.pid] } },
	]);
	const restored = listed(successor.table);
	const stop = await successor.table.stop({ op: "stop", unit: KEY, timeoutMs: 0 });
	expect({
		mark: row.pidStartedAt,
		restored: restored.state,
		pids: restored.pids,
		stopped: stop.unit.state,
		other: other.status(),
	}).toEqual({
		mark: undefined,
		restored: "stopping",
		pids: [other.pid],
		stopped: "stopping",
		other: ProcessStatus.Running,
	});
	// Once nothing has the pid any more, the unit has provably ended.
	other.signal(9);
	const ended = await settled(
		() => listed(successor.table),
		unit => unit.state !== "stopping",
		5_000,
	);
	expect({ state: ended.state, pids: ended.pids }).toEqual({ state: "exited", pids: [] });
}, 60_000);

it("signals no process that took the pid of a detached unit whose start could not be read, on a send or a stop", async () => {
	const dir = scratch();
	const previous = await startTable(dir);
	const blind = noDescriptor();
	const opened = await previous.table.open(connection(), request(dir, { hold: "detached" }));
	blind.mockRestore();
	pin(opened.unit.pids[0]);
	const row = stored(previous.store);
	if (!row) throw new Error(`${KEY} was not stored`);
	const other = stranger();
	const successor = await startTable(dir, [
		{ ...row, pid: other.pid, snapshot: { ...row.snapshot, pids: [other.pid] } },
	]);
	const restored = listed(successor.table);
	const sent = await successor.table.send({ op: "send", unit: KEY, signal: "SIGTERM" }).then(
		() => "sent",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	const stop = await successor.table.stop({ op: "stop", unit: KEY, timeoutMs: 0 });
	expect({
		mark: row.pidStartedAt,
		restored: restored.state,
		sent,
		stopped: stop.unit.state,
		pids: stop.unit.pids,
		other: other.status(),
	}).toEqual({
		mark: undefined,
		restored: "running",
		sent: `Unit ${KEY}: process ${other.pid} was not signalled: nothing proves it is still this unit's process (its start was never recorded)`,
		stopped: "stopping",
		pids: [other.pid],
		other: ProcessStatus.Running,
	});
}, 60_000);

it("leaves a service it cannot read stopping while no descriptor is free, and starts no second copy", async () => {
	const dir = scratch();
	const { table } = await startTable(dir);
	const first = await openSleeper(table, dir, { hold: "persist" });
	const blind = noDescriptor();
	const stop = await table.stop({ op: "stop", unit: KEY, timeoutMs: 0 });
	const restart = await table.restart({ op: "restart", unit: KEY }).then(
		result => ({ pid: result.unit.pids[0], refusal: undefined }),
		(error: unknown) => ({ pid: undefined, refusal: error instanceof Error ? error.message : String(error) }),
	);
	blind.mockRestore();
	if (restart.pid !== undefined && restart.pid !== first.unit.pids[0]) pin(restart.pid);
	const { text } = await table.logs({ op: "logs", unit: KEY, lines: 20, head: false, follow: false, timeoutMs: 0 });
	expect({
		stopped: stop.unit.state,
		pids: stop.unit.pids,
		second: restart.pid,
		refusal: restart.refusal,
		said: text.includes(
			`process ${first.unit.pids[0]} was not signalled: nothing proves it is still this unit's process (its start cannot be read now)`,
		),
		first: first.ref.status(),
	}).toEqual({
		stopped: "stopping",
		pids: first.unit.pids,
		second: undefined,
		refusal: `Service ${KEY} did not stop`,
		said: true,
		first: ProcessStatus.Running,
	});
	// With descriptors free again, a stop reaches the process.
	const again = await table.stop({ op: "stop", unit: KEY, timeoutMs: 2_000 });
	expect({ state: again.unit.state, first: first.ref.status() }).toEqual({
		state: "exited",
		first: ProcessStatus.Exited,
	});
}, 60_000);

it("keeps a re-adopted detached service running while no descriptor is free, and opens no second copy", async () => {
	const dir = scratch();
	const previous = await startTable(dir);
	const first = await openSleeper(previous.table, dir, { hold: "detached" });
	const row = stored(previous.store);
	if (!row) throw new Error(`${KEY} was not stored`);
	// After a daemon crash, its successor watches the detached process by its pid.
	const successor = await startTable(dir, [row]);
	const restored = listed(successor.table).state;
	const blind = noDescriptor();
	// Negative contract: no poll may settle the unit. The daemon polls a detached unit on a real 250 ms timer and the
	// check has no event to await, so a real wait over several polls is the probe.
	await Bun.sleep(1_000);
	const during = listed(successor.table);
	const reopened = await successor.table.open(connection(), request(dir, { hold: "detached" }));
	blind.mockRestore();
	if (reopened.created) pin(reopened.unit.pids[0]);
	expect({
		restored,
		during: during.state,
		pids: during.pids,
		created: reopened.created,
		first: first.ref.status(),
	}).toEqual({
		restored: "running",
		during: "running",
		pids: first.unit.pids,
		created: false,
		first: ProcessStatus.Running,
	});
}, 60_000);

it("writes a service's exit once the store takes writes again, without a busy retry while it refuses them", async () => {
	const dir = scratch();
	const { table, store } = await startTable(dir);
	const first = await openSleeper(table, dir, { hold: "persist" });
	const disk = fullDisk(store);
	first.ref.signal(9);
	const exited = await settled(
		() => listed(table).state,
		state => state === "failed" || state === "exited",
		5_000,
	);
	const whileFull = stored(store)?.snapshot.state;
	// Negative contract: the store is not retried in a busy loop. The retries run on the daemon's real timers and no
	// event marks their absence, so the attempts are counted over a real wait.
	await Bun.sleep(2_000);
	const attemptsWhileFull = disk.spy.mock.calls.length;
	disk.heal();
	const row = await settled(
		() => stored(store),
		unit => unit?.snapshot.state !== "running",
		10_000,
	);
	expect({
		exited,
		whileFull,
		busy: attemptsWhileFull > 10,
		state: row?.snapshot.state,
		exitCode: row?.snapshot.exitCode,
		pid: row?.pid,
	}).toEqual({ exited: "failed", whileFull: "running", busy: false, state: "failed", exitCode: 137, pid: undefined });
}, 60_000);

it("writes a detached service's pid once the store takes writes again, so a restarted daemon keeps it", async () => {
	const dir = scratch();
	const previous = await startTable(dir);
	// The write that records the launched process fails.
	const disk = fullDisk(previous.store, unit => unit.pid !== undefined);
	const first = await openSleeper(previous.table, dir, { hold: "detached" });
	const whileFull = stored(previous.store);
	disk.heal();
	const row = await settled(
		() => stored(previous.store),
		unit => unit?.pid !== undefined,
		10_000,
	);
	if (!row) throw new Error(`${KEY} was not stored`);
	const successor = await startTable(dir, [row]);
	const restored = listed(successor.table);
	expect({
		whileFull: whileFull?.pid,
		pid: row.pid,
		marked: row.pidStartedAt !== undefined,
		restored: restored.state,
		pids: restored.pids,
		first: first.ref.status(),
	}).toEqual({
		whileFull: undefined,
		pid: first.unit.pids[0],
		marked: true,
		restored: "running",
		pids: first.unit.pids,
		first: ProcessStatus.Running,
	});
}, 60_000);
