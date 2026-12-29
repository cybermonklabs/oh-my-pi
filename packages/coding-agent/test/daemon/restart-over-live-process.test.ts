/**
 * A unit whose stop did not end its process must not be recorded as ended, and nothing may launch a second process
 * under its key while the first still runs.
 *
 * `#stopEntry` terminates the process and then waits a bounded time for the entry to settle. A terminate that returns
 * while the process is still there (one blocked in uninterruptible I/O, such as a read from a hung FUSE or NFS mount,
 * with SIGKILL pending; or one whose exit frees a very large heap) used to be settled anyway on several paths: the stop
 * itself, a PTY run the native layer gave up waiting for, and a daemon handover. Each cleared the unit's pid, and a
 * restart then launched beside the live process.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus, type PtyRunResult, PtySession } from "@oh-my-pi/pi-natives";
import { runPsCommand } from "../../src/cli/ps-cli";
import * as daemonClientModule from "../../src/daemon/client";
import {
	DAEMON_DIR_ENV,
	type DaemonClient,
	type DaemonEvent,
	GLOBAL_SCOPE,
	type UnitPolicy,
} from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";

const KEY = "survivor";
const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function connection(): UnitConnection & { closed: boolean } {
	return { client: { connectionId: crypto.randomUUID(), pid: 0, build: "" }, closed: false, send() {} };
}

/** A private directory that also holds the unit logs, so nothing lands in the user's daemon directory. */
function scratch(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-restart-live-"));
	const previous = process.env[DAEMON_DIR_ENV];
	process.env[DAEMON_DIR_ENV] = dir;
	cleanups.push(
		() => (previous === undefined ? delete process.env[DAEMON_DIR_ENV] : (process.env[DAEMON_DIR_ENV] = previous)),
		() => fs.rmSync(dir, { recursive: true, force: true }),
	);
	return dir;
}

async function startTable(dir: string, resumed = false) {
	const store = DaemonStore.open(path.join(dir, "daemon.db"));
	const table = new UnitTable({ store, modules: [], resumed, leaseGraceMs: 60_000, onLivenessChange() {} });
	await table.start();
	cleanups.push(
		() => store.close(),
		() => table.shutdown(),
	);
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

async function openService(table: UnitTable, dir: string, survive?: UnitPolicy["survive"], pty = false) {
	const opened = await table.open(connection(), {
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key: KEY,
		lease: false,
		proc: {
			application: "/bin/sh",
			args: ["-c", "echo armed; exec sleep 600"],
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			cwd: dir,
			pty,
			ready: { log: "armed", timeoutMs: 5_000 },
		},
		policy: survive === undefined ? { hold: "persist" } : { hold: "persist", survive },
	});
	return { unit: opened.unit, ref: pin(opened.unit.pids[0]) };
}

/**
 * The terminate returns `false` with the process still running, as it does for a process that cannot act on a pending
 * SIGKILL yet (one blocked in uninterruptible I/O).
 */
function refuseTerminate() {
	const spy = spyOn(Process.prototype, "terminate").mockImplementation(() => Promise.resolve(false));
	cleanups.push(() => spy.mockRestore());
	return spy;
}

function listed(table: UnitTable) {
	const unit = table.list({ op: "list" }).units.find(candidate => candidate.key === KEY);
	if (!unit) throw new Error(`${KEY} is not listed`);
	return unit;
}

async function restartOutcome(table: UnitTable) {
	return table.restart({ op: "restart", unit: KEY }).then(
		result => ({ pid: result.unit.pids[0], error: undefined }),
		(error: unknown) => ({ pid: undefined, error: error instanceof Error ? error.message : String(error) }),
	);
}

async function settles(table: UnitTable): Promise<string> {
	for (let tries = 0; tries < 200 && listed(table).state === "stopping"; tries++) await Bun.sleep(25);
	return listed(table).state;
}

it("refuses a restart whose stop left the unit's process running, instead of launching over it", async () => {
	const dir = scratch();
	const { table } = await startTable(dir);
	const first = await openService(table, dir);
	const terminate = refuseTerminate();
	const restarted = await restartOutcome(table);
	expect({
		signalled: terminate.mock.calls.length > 0,
		// Either the restart refused, or it acknowledged a replacement; it may not do the second while the process it
		// replaces is still there.
		launchedOverALiveProcess: restarted.pid !== undefined && restarted.pid !== first.unit.pids[0],
		refusal: restarted.error,
		firstRunning: first.ref.status(),
	}).toEqual({
		signalled: true,
		launchedOverALiveProcess: false,
		refusal: `Service ${KEY} did not stop`,
		firstRunning: ProcessStatus.Running,
	});
}, 60_000);

it("keeps a unit whose PTY run was given up while its process runs, and settles it when that process exits", async () => {
	const dir = scratch();
	const { table } = await startTable(dir);
	// The native run resolves `cancelled` with no exit status when it stops waiting for a child that outlived its kill.
	const gaveUp = Promise.withResolvers<PtyRunResult>();
	const startArgv = PtySession.prototype.startArgv;
	const start = spyOn(PtySession.prototype, "startArgv").mockImplementation(function (this: PtySession, ...args) {
		return Promise.race([startArgv.apply(this, args), gaveUp.promise]);
	});
	cleanups.push(() => start.mockRestore());
	const first = await openService(table, dir, "exec", true);
	refuseTerminate();
	// The first kill makes the native run give up. The native session is closed from then on and refuses later calls,
	// as `pty.rs` does once the run has resolved.
	const closed = new PtySession();
	const nativeKill = PtySession.prototype.kill;
	let killCalls = 0;
	const kill = spyOn(PtySession.prototype, "kill").mockImplementation(() => {
		if (++killCalls === 1) gaveUp.resolve({ cancelled: true, timedOut: false });
		else nativeKill.call(closed);
	});
	cleanups.push(() => kill.mockRestore());
	await table.stop({ op: "stop", unit: KEY, timeoutMs: 0 });
	await Bun.sleep(200);
	const afterGivingUp = listed(table);
	// A second stop that also times out reaches the process through its pin, not through the closed session.
	const retried = await table.stop({ op: "stop", unit: KEY, timeoutMs: 0 }).then(
		result => result.unit.state,
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	const restarted = await restartOutcome(table);
	expect({
		killCalls,
		state: afterGivingUp.state,
		pid: afterGivingUp.pids[0],
		retried,
		refusal: restarted.error,
		firstRunning: first.ref.status(),
	}).toEqual({
		killCalls: 1,
		state: "stopping",
		pid: first.unit.pids[0],
		retried: "stopping",
		refusal: `Service ${KEY} did not stop`,
		firstRunning: ProcessStatus.Running,
	});
	first.ref.signal(9);
	expect(await settles(table)).toBe("exited");
	expect(listed(table).pids).toEqual([]);
}, 60_000);

it("keeps a unit whose kill during a daemon handover did not end its process, and refuses to restart over it", async () => {
	const dir = scratch();
	const previous = await startTable(dir);
	const first = await openService(previous.table, dir, "none");
	refuseTerminate();
	await previous.table.prepareReexec();
	await previous.table.releaseLogs();
	previous.table.reexecFds();
	expect(listed(previous.table).state).toBe("stopping");
	const successor = await startTable(dir, true);
	const restored = listed(successor.table);
	const restarted = await restartOutcome(successor.table);
	expect({
		restored: restored.state,
		pid: restored.pids[0],
		refusal: restarted.error,
		firstRunning: first.ref.status(),
	}).toEqual({
		restored: "stopping",
		pid: first.unit.pids[0],
		refusal: `Service ${KEY} did not stop`,
		firstRunning: ProcessStatus.Running,
	});
	first.ref.signal(9);
	expect(await settles(successor.table)).toBe("exited");
}, 60_000);

it("owes a recovered unit's owner its completion when a process the recovery could not kill exits later", async () => {
	const dir = scratch();
	const owner = "owner-session";
	const previous = await startTable(dir);
	// The owner was subscribed when the unit started, so its row records an owner that takes completions.
	previous.table.subscribe(connection(), { op: "subscribe", subscriptionId: "previous", owners: [owner] });
	const opened = await previous.table.open(connection(), {
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key: KEY,
		owner,
		lease: false,
		proc: { application: "/bin/sleep", args: ["600"], env: {}, cwd: dir, pty: false },
		policy: { hold: "persist", survive: "none" },
	});
	const root = pin(opened.unit.pids[0]);
	// The last daemon died with the unit running: its successor starts from the same stored row.
	const stored = previous.store.loadUnits().find(unit => unit.key === KEY);
	if (!stored) throw new Error(`${KEY} was not stored`);
	const successorDir = path.join(dir, "successor");
	fs.mkdirSync(successorDir);
	const successorStore = DaemonStore.open(path.join(successorDir, "daemon.db"));
	cleanups.push(() => successorStore.close());
	successorStore.saveUnit(stored);
	const terminate = refuseTerminate();
	const successor = new UnitTable({
		store: successorStore,
		modules: [],
		resumed: false,
		leaseGraceMs: 60_000,
		onLivenessChange() {},
	});
	cleanups.push(() => successor.shutdown());
	await successor.start();
	terminate.mockRestore();
	const delivered: DaemonEvent[] = [];
	const watcher = { ...connection(), send: (event: DaemonEvent) => void delivered.push(event) };
	successor.subscribe(watcher, { op: "subscribe", subscriptionId: "successor", owners: [owner] });
	const restored = listed(successor).state;
	delivered.length = 0;
	root.signal(9);
	const settled = await settles(successor);
	const row = successorStore.loadUnits().find(unit => unit.key === KEY);
	expect({
		restored,
		settled,
		reason: row?.snapshot.exitReason,
		queued: row?.pendingCompletions.length,
		delivered: delivered.filter(event => event.ev === "completed").length,
	}).toEqual({ restored: "stopping", settled: "exited", reason: "daemon exited", queued: 1, delivered: 1 });
}, 60_000);

it("leaves a unit's spec and policy as they were when a move to detached cannot stop it", async () => {
	const dir = scratch();
	const { table, store } = await startTable(dir);
	const first = await openService(table, dir, "exec");
	refuseTerminate();
	const refusal = await table.mode({ op: "mode", unit: KEY, mode: "detached" }).then(
		() => undefined,
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	const stored = store.loadUnits().find(unit => unit.key === KEY);
	expect({
		refusal,
		policy: listed(table).policy,
		storedPolicy: stored?.policy,
		firstRunning: first.ref.status(),
	}).toEqual({
		refusal: `Service ${KEY} did not stop`,
		policy: first.unit.policy,
		storedPolicy: first.unit.policy,
		firstRunning: ProcessStatus.Running,
	});
}, 60_000);

it("reports a stop whose process is still running as still stopping, with a failing exit status", async () => {
	const dir = scratch();
	const { table } = await startTable(dir);
	const first = await openService(table, dir);
	refuseTerminate();
	// `omp ps` against this table: the daemon client answers each request from it.
	const client = {
		async request(operation: { op: string }) {
			if (operation.op === "list") return table.list(operation as never);
			if (operation.op === "stop") return table.stop(operation as never);
			throw new Error(`unexpected request ${operation.op}`);
		},
	} as unknown as DaemonClient;
	const clientSpy = spyOn(daemonClientModule, "daemonClient").mockResolvedValue(client);
	cleanups.push(() => clientSpy.mockRestore());
	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
	cleanups.push(() => log.mockRestore());
	const exitCode = process.exitCode;
	cleanups.push(() => {
		process.exitCode = exitCode ?? 0;
	});
	await runPsCommand({
		action: "stop",
		name: KEY,
		flags: { all: false, json: false, plain: true, follow: false, head: false, timeout: 0 },
	});
	expect({
		said: lines.some(line => line.startsWith("Still stopping ")),
		saidStopped: lines.some(line => line.startsWith("Stopped ")),
		exitCode: process.exitCode,
		firstRunning: first.ref.status(),
	}).toEqual({ said: true, saidStopped: false, exitCode: 1, firstRunning: ProcessStatus.Running });
}, 60_000);
