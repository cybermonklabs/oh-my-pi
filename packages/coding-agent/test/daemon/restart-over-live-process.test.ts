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
	type OpenRequest,
	type UnitPolicy,
	type UnitSnapshot,
} from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";

const KEY = "survivor";
const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
	// Every cleanup runs, so one that fails still leaves `OMP_DAEMON_DIR` restored and the scratch directory removed.
	const failures: unknown[] = [];
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length > 0) throw new AggregateError(failures, "test cleanup failed");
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

/** Ends `ref` and its group at cleanup, whatever the test did to it. */
function endAtCleanup(ref: Process): void {
	cleanups.push(() => ref.terminate({ group: true, gracefulMs: -1, timeoutMs: 2_000 }).catch(() => undefined));
}

/** A pin on a live process, ended at cleanup whatever the test did to it. */
function pin(pid: number | undefined): Process {
	const ref = pid === undefined ? null : Process.fromPid(pid);
	if (!ref) throw new Error(`no live process ${pid}`);
	endAtCleanup(ref);
	expect(ref.status()).toBe(ProcessStatus.Running);
	return ref;
}

function serviceRequest(dir: string, survive?: UnitPolicy["survive"], pty = false, owner?: string): OpenRequest {
	return {
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key: KEY,
		owner,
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
	};
}

async function openService(
	table: UnitTable,
	dir: string,
	survive?: UnitPolicy["survive"],
	pty = false,
	owner?: string,
) {
	const opened = await table.open(connection(), serviceRequest(dir, survive, pty, owner));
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

/** The pid a launching request answered with, or its refusal. */
async function launchOutcome(request: Promise<{ unit: UnitSnapshot }>) {
	return request.then(
		result => {
			const pid = result.unit.pids[0];
			// A request that launched beside the live process must not leave that launch running past the test.
			const launched = pid === undefined ? null : Process.fromPid(pid);
			if (launched) endAtCleanup(launched);
			return { pid, error: undefined };
		},
		(error: unknown) => ({ pid: undefined, error: error instanceof Error ? error.message : String(error) }),
	);
}

function restartOutcome(table: UnitTable) {
	return launchOutcome(table.restart({ op: "restart", unit: KEY }));
}

async function settles(table: UnitTable, from: readonly string[] = ["stopping"]): Promise<string> {
	for (let tries = 0; tries < 200 && from.includes(listed(table).state); tries++) await Bun.sleep(25);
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
	// No launch followed the refusal, so the process that outlived the stop exits as stopped, not as restarting.
	first.ref.signal(9);
	expect({ settled: await settles(table), reason: listed(table).exitReason }).toEqual({
		settled: "exited",
		reason: "stopped",
	});
}, 60_000);

it("refuses to replace a service whose stop left its process running, instead of launching beside it", async () => {
	const dir = scratch();
	const { table } = await startTable(dir);
	const first = await openService(table, dir);
	refuseTerminate();
	// A service launch from the bash tool opens with `replace: true`.
	const replaced = await launchOutcome(table.open(connection(), { ...serviceRequest(dir), replace: true }));
	expect({
		launchedBesideALiveProcess: replaced.pid !== undefined && replaced.pid !== first.unit.pids[0],
		refusal: replaced.error,
		state: listed(table).state,
		firstRunning: first.ref.status(),
	}).toEqual({
		launchedBesideALiveProcess: false,
		refusal: `Service ${KEY} did not stop`,
		state: "stopping",
		firstRunning: ProcessStatus.Running,
	});
	// No launch followed the refusal, so the process exits as stopped, not as replaced.
	first.ref.signal(9);
	expect({ settled: await settles(table), reason: listed(table).exitReason }).toEqual({
		settled: "exited",
		reason: "stopped",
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
		// The daemon drops the closed session, so nothing it does later (this stop, a handover's `masterFd()`, a `send`)
		// calls into a session that refuses every call.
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

it("ignores a cancelled PTY result from an old launch without waiting on its replacement", async () => {
	const dir = scratch();
	const { table } = await startTable(dir);
	const lateResult = Promise.withResolvers<PtyRunResult>();
	const startArgv = PtySession.prototype.startArgv;
	const start = spyOn(PtySession.prototype, "startArgv").mockImplementationOnce(function (this: PtySession, ...args) {
		void startArgv.apply(this, args).catch(lateResult.reject);
		return lateResult.promise;
	});
	cleanups.push(() => start.mockRestore());
	const first = await openService(table, dir, "exec", true);
	// The stop can settle from the process status while the old PTY result is still withheld.
	const kill = spyOn(PtySession.prototype, "kill").mockImplementationOnce(() => {});
	cleanups.push(() => kill.mockRestore());
	const stopped = await table.stop({ op: "stop", unit: KEY, timeoutMs: 0 });
	expect(stopped.unit.state).toBe("exited");
	const restarted = await table.restart({ op: "restart", unit: KEY });
	const replacement = pin(restarted.unit.pids[0]);
	expect(replacement.pid).not.toBe(first.ref.pid);

	const wait = spyOn(Process.prototype, "waitForExit");
	cleanups.push(() => wait.mockRestore());
	try {
		lateResult.resolve({ cancelled: true, timedOut: false });
		await lateResult.promise;
		const current = listed(table);
		expect(["starting", "ready"]).toContain(current.state);
		expect(current.pids).toEqual([replacement.pid]);
		expect(replacement.status()).toBe(ProcessStatus.Running);
		// An older launch's result starts no work against the replacement: no exit wait that outlives the result.
		expect(wait).not.toHaveBeenCalled();
	} finally {
		// Ended here and waited out, so the table's shutdown does not meet a run whose result it has not read yet.
		replacement.signal(9);
		await settles(table, ["starting", "ready", "stopping"]);
	}
}, 60_000);

it("stops a unit whose native PTY run ended before the daemon received its result", async () => {
	const dir = scratch();
	const { table } = await startTable(dir);
	const nativeResult = Promise.withResolvers<PtyRunResult>();
	const withheld = Promise.withResolvers<PtyRunResult>();
	let session: PtySession | undefined;
	const startArgv = PtySession.prototype.startArgv;
	const start = spyOn(PtySession.prototype, "startArgv").mockImplementationOnce(function (this: PtySession, ...args) {
		session = this;
		void startArgv.apply(this, args).then(nativeResult.resolve, nativeResult.reject);
		return withheld.promise;
	});
	cleanups.push(() => start.mockRestore());
	const first = await openService(table, dir, "exec", true);
	first.ref.signal(9);
	const result = await nativeResult.promise;
	try {
		expect(session?.pid()).toBeNull();
		const stopped = await table.stop({ op: "stop", unit: KEY, timeoutMs: 0 });
		expect(stopped.unit.state).toBe("exited");
	} finally {
		withheld.resolve(result);
		await withheld.promise;
	}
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

it("owes no completion for a unit a daemon handover left stopping, when its process exits later", async () => {
	const dir = scratch();
	const owner = "owner-session";
	const previous = await startTable(dir);
	// The owner takes completions, so a completion queued for it below would be recorded and delivered.
	previous.table.subscribe(connection(), { op: "subscribe", subscriptionId: "previous", owners: [owner] });
	const first = await openService(previous.table, dir, "none", false, owner);
	refuseTerminate();
	await previous.table.prepareReexec();
	await previous.table.releaseLogs();
	previous.table.reexecFds();
	const successor = await startTable(dir, true);
	const delivered: DaemonEvent[] = [];
	const watcher = { ...connection(), send: (event: DaemonEvent) => void delivered.push(event) };
	successor.table.subscribe(watcher, { op: "subscribe", subscriptionId: "successor", owners: [owner] });
	const restored = listed(successor.table).state;
	first.ref.signal(9);
	const settled = await settles(successor.table);
	const row = successor.store.loadUnits().find(unit => unit.key === KEY);
	// The handover's stop was the daemon's own request, which owes the owner no completion, as when its kill works.
	expect({
		restored,
		settled,
		queued: row?.pendingCompletions.length,
		delivered: delivered.filter(event => event.ev === "completed").length,
	}).toEqual({ restored: "stopping", settled: "exited", queued: 0, delivered: 0 });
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

it.each([
	{ unit: "service whose process outlived the stop", kind: "service", said: "Still stopping", exitCode: 1 },
	// A registered process (an eval kernel, a bash `pty:` row) only leaves the board on a stop and stays `running`.
	{ unit: "registered external process", kind: "external", said: "Stopped", exitCode: 0 },
] as const)(
	"reports `omp ps stop` of a $unit as `$said` with exit status $exitCode",
	async ({ kind, said, exitCode }) => {
		const dir = scratch();
		const { table } = await startTable(dir);
		let live: Process | null;
		if (kind === "service") {
			live = (await openService(table, dir)).ref;
			refuseTerminate();
		} else {
			const child = Bun.spawn(["sleep", "600"]);
			cleanups.push(() => child.kill(9));
			live = Process.fromPid(child.pid);
			table.register(connection(), {
				op: "register",
				kind: "external",
				scope: GLOBAL_SCOPE,
				key: KEY,
				label: "js eval",
				pid: child.pid,
			});
		}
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
		const previousExitCode = process.exitCode;
		cleanups.push(() => {
			process.exitCode = previousExitCode ?? 0;
		});
		process.exitCode = 0;
		await runPsCommand({
			action: "stop",
			name: KEY,
			flags: { all: false, json: false, plain: true, follow: false, head: false, timeout: 0 },
		});
		expect({
			said: lines.flatMap(line =>
				(["Stopped", "Still stopping"] as const).filter(word => line.startsWith(`${word} `)),
			),
			exitCode: process.exitCode,
			running: live?.status(),
		}).toEqual({ said: [said], exitCode, running: ProcessStatus.Running });
	},
	60_000,
);
