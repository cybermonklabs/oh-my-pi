import { expect, it, mock, spyOn } from "bun:test";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import * as fs from "@oh-my-pi/pi-utils/fs-promises";
import type { DaemonModule } from "../../src/daemon/module";
import { daemonDbPath, unitLogDir } from "../../src/daemon/paths";
import { GLOBAL_SCOPE, type UnitPolicy, type UnitSnapshot } from "../../src/daemon/protocol";
import { DaemonStore, readStoredUnits } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

const POLICY: UnitPolicy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };

for (const operation of ["shutdown", "prepareReexec"] as const) {
	it(`${operation} stops later units and closes resources after one refusal`, async () => {
		const isolated = await IsolatedDaemon.create();
		const store = DaemonStore.open(daemonDbPath());
		const resource = await fs.open(path.join(isolated.dir, "module-resource"), "w");
		const module: DaemonModule = {
			kind: "bulk-cleanup",
			version: 1,
			policy: () => POLICY,
			open() {
				throw new Error("this fixture owns a module resource, not a module unit");
			},
			dispose: () => resource.close(),
		};
		const table = new UnitTable({ store, modules: [module], resumed: false, leaseGraceMs: 0, onLivenessChange() {} });
		const connection: UnitConnection = {
			client: { connectionId: crypto.randomUUID(), pid: process.pid, build: "" },
			closed: false,
			send() {},
		};
		const units: UnitSnapshot[] = [];
		const logs = new Map<string, fs.FileHandle>();
		const realOpen = fs.open.bind(fs);
		// Observe the real handles; every open, write and close still runs against the filesystem.
		spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await realOpen(file, flags, mode);
			if (typeof file === "string" && path.basename(file) === "output.log") logs.set(file, handle);
			return handle;
		});
		const fromPid = Process.fromPid.bind(Process);
		const refusal = new Error("first unit stop refused");
		let refusedPid: number | undefined;
		let refusals = 0;
		spyOn(Process, "fromPid").mockImplementation(candidate => {
			const target = fromPid(candidate);
			if (target && candidate === refusedPid) {
				spyOn(target, "terminate").mockImplementation(() => {
					refusals++;
					return Promise.reject(refusal);
				});
			}
			return target;
		});
		async function launch(key: string, survive: UnitPolicy["survive"]): Promise<UnitSnapshot> {
			const opened = await table.open(connection, {
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key,
				proc: {
					application: process.execPath,
					// A real child remains live until signalled; the test never waits for this interval.
					args: ["-e", "setInterval(() => {}, 60_000)"],
					env: {},
					cwd: isolated.dir,
					pty: false,
				},
				policy: { ...POLICY, survive },
				lease: false,
				awaitReady: false,
			});
			units.push(opened.unit);
			return opened.unit;
		}
		/** Lifts the refusal and ends every unit's real process, then releases the table, store and fixture. */
		async function cleanUp(): Promise<void> {
			mock.restore();
			const killed = await Promise.allSettled(
				units
					.flatMap(unit => unit.pids)
					.map(pid => fromPid(pid)?.terminate({ group: true, gracefulMs: 0, timeoutMs: 2_000 })),
			);
			try {
				await table.shutdown();
			} finally {
				await resource.close();
				store.close();
				await isolated.dispose();
			}
			for (const result of killed) if (result.status === "rejected") throw result.reason;
		}
		try {
			await table.start();
			const first = await launch("first-refused", "none");
			refusedPid = first.pids[0];
			if (refusedPid === undefined) throw new Error("the first unit has no real process");
			const mark = fromPid(refusedPid)?.startMark;
			if (mark == null) throw new Error("the first unit cannot be identity-pinned");
			const second = await launch("second-stops", "none");
			const secondPid = second.pids[0];
			if (secondPid === undefined) throw new Error("the second unit has no real process");
			const secondProcess = fromPid(secondPid);
			if (!secondProcess) throw new Error("the second unit already exited");
			const survivor = await launch("survives", operation === "shutdown" ? "detached" : "exec");
			const survivorPid = survivor.pids[0];
			if (survivorPid === undefined) throw new Error("the surviving unit has no real process");
			const log = logs.get(path.join(unitLogDir(first.id), "output.log"));
			if (!log) throw new Error("the first unit did not open its real output log");
			await log.stat();

			const failure: unknown = await table[operation]().then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failure).toBeInstanceOf(AggregateError);
			if (!(failure instanceof AggregateError))
				throw new Error("the bulk operation did not report its stop failure");
			expect(failure.errors).toEqual([refusal]);
			expect(failure.message).toContain(refusal.message);
			expect(refusals).toBeGreaterThan(0);
			expect(fromPid(refusedPid)?.status()).toBe(ProcessStatus.Running);
			expect(fromPid(refusedPid)?.startMark).toBe(mark);
			expect((await table.describe({ op: "describe", unit: first.id })).unit).toMatchObject({
				state: "stopping",
				generation: first.generation,
				pids: first.pids,
			});
			expect(readStoredUnits(daemonDbPath()).find(unit => unit.id === first.id)?.snapshot).toMatchObject({
				state: "stopping",
				generation: first.generation,
				pids: first.pids,
			});
			expect(await secondProcess.waitForExit({ timeoutMs: 2_000 })).toBe(true);
			expect((await table.describe({ op: "describe", unit: second.id })).unit).toMatchObject({
				state: "exited",
				pids: [],
			});
			expect(fromPid(survivorPid)?.status()).toBe(ProcessStatus.Running);
			expect((await table.describe({ op: "describe", unit: survivor.id })).unit.policy.survive).toBe(
				operation === "shutdown" ? "detached" : "exec",
			);
			// Disposal must close the real module resource even though the first native stop failed.
			await expect(resource.stat()).rejects.toMatchObject({ code: "EBADF" });
			if (operation === "shutdown") await expect(log.stat()).rejects.toMatchObject({ code: "EBADF" });
			else await log.stat(); // releaseLogs only follows a successful re-exec preparation.
		} catch (error) {
			// Cleanup still runs, but a cleanup failure must not replace the assertion failure being reported.
			await cleanUp().catch(() => undefined);
			throw error;
		}
		await cleanUp();
	}, 20_000);
}
