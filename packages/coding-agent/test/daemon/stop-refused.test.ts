// Real unified daemon, IPC client and service children; only the native stop operation is replaced.
import { describe, expect, it, mock, spyOn } from "bun:test";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import * as natives from "@oh-my-pi/pi-natives";
import { probeDaemon } from "../../src/daemon/client";
import { daemonDbPath } from "../../src/daemon/paths";
import { GLOBAL_SCOPE, type DaemonClient } from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { DaemonStore, readStoredUnits } from "../../src/daemon/store";
import { UnitTable } from "../../src/daemon/units";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const KEY = "stop-refused";

async function expectStillStopping(client: DaemonClient, pid: number): Promise<void> {
	expect(Process.fromPid(pid)?.status()).toBe(ProcessStatus.Running);
	const described = await client.request({ op: "describe", unit: KEY });
	expect(described.unit).toMatchObject({ state: "stopping", pids: [pid] });
	expect(described.unit.exitedAt).toBeUndefined();
}

/** Real child lifetimes and native exit waits cannot use fake timers across process boundaries. */
async function withRefusingUnit(
	terminate: (real: Process["terminate"], options: Parameters<Process["terminate"]>[0]) => Promise<boolean>,
	body: (client: DaemonClient, pid: number) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	const finished = startDaemonFromEnvironment();
	let client: DaemonClient | undefined;
	let pid: number | undefined;
	try {
		client = await waitFor(probeDaemon, "in-process daemon to listen");
		const opened = await client.open({
			kind: "proc",
			scope: { kind: "project", dir: isolated.dir },
			key: KEY,
			proc: {
				application: process.execPath,
				args: ["-e", "setInterval(() => {}, 1_000)"],
				env: {},
				cwd: isolated.dir,
				pty: false,
			},
			policy: { hold: "persist", restart: "no", survive: "exec" },
		});
		pid = opened.unit.pids[0];
		if (pid === undefined) throw new Error("the daemon did not start the unit");
		const fromPid = Process.fromPid.bind(Process);
		spyOn(Process, "fromPid").mockImplementation(candidate => {
			const target = fromPid(candidate);
			if (target && candidate === pid) {
				const real = target.terminate.bind(target);
				spyOn(target, "terminate").mockImplementation(options => terminate(real, options));
			}
			return target;
		});
		await body(client, pid);
	} finally {
		mock.restore();
		if (pid !== undefined) await Process.fromPid(pid)?.terminate({ group: true, timeoutMs: 2_000 });
		await client?.request({ op: "shutdown" }).catch(() => undefined);
		client?.close();
		await finished;
		process.title = previousTitle;
		await isolated.dispose();
	}
}

function partlyKilled(killed: number): Error {
	return new Error(
		`cannot read the process table: Too many open files: signalled ${killed} processes of the family, ` +
			"but one the walk could not read may not have been",
	);
}

describe("a launched unit's failed native stop", () => {
	it("surfaces a refusal and keeps the live unit in stopping state", async () => {
		await withRefusingUnit(
			() => Promise.reject(new Error("terminate refused")),
			async (client, pid) => {
				await expect(client.request({ op: "stop", unit: KEY, timeoutMs: 300 })).rejects.toThrow(
					"terminate refused",
				);
				await expectStillStopping(client, pid);
			},
		);
	}, 20_000);

	it("accepts a partial walk only after the real process has exited", async () => {
		await withRefusingUnit(
			async (real, options) => {
				await real(options);
				throw partlyKilled(1);
			},
			async (client, pid) => {
				const stopped = await client.request({ op: "stop", unit: KEY, timeoutMs: 300 });
				expect(stopped.unit.state).toBe("exited");
				expect(stopped.unit.pids).toEqual([]);
				expect(Process.fromPid(pid)?.status()).not.toBe(ProcessStatus.Running);
			},
		);
	}, 20_000);

	it("rejects a partial walk that leaves the real process alive", async () => {
		await withRefusingUnit(
			() => Promise.reject(partlyKilled(0)),
			async (client, pid) => {
				await expect(client.request({ op: "stop", unit: KEY, timeoutMs: 300 })).rejects.toThrow(
					"the walk could not read",
				);
				await expectStillStopping(client, pid);
			},
		);
	}, 20_000);

	it("rejects a native terminate timeout instead of returning a successful live stop", async () => {
		await withRefusingUnit(
			() => Promise.resolve(false),
			async (client, pid) => {
				await expect(client.request({ op: "stop", unit: KEY, timeoutMs: 300 })).rejects.toThrow("did not stop");
				await expectStillStopping(client, pid);
			},
		);
	}, 20_000);
});

/** TERM is really ignored; the stop must reach its native family-kill escalation. */
async function withAdoptedUnit(
	familyKill: (kill: () => number) => number,
	body: (client: DaemonClient, pid: number) => Promise<void>,
): Promise<void> {
	const isolated = await IsolatedDaemon.create();
	const previousTitle = process.title;
	const finished = startDaemonFromEnvironment();
	let child: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
	let client: DaemonClient | undefined;
	try {
		child = Bun.spawn(["/bin/sh", "-c", "trap '' TERM; echo armed; exec sleep 600"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			detached: true,
		});
		const reader = child.stdout.getReader();
		try {
			const ready = await reader.read();
			if (!ready.value) throw new Error("the adopted process exited before ignoring TERM");
			expect(new TextDecoder().decode(ready.value)).toBe("armed\n");
		} finally {
			reader.releaseLock();
		}
		client = await waitFor(probeDaemon, "in-process daemon to listen");
		const adopted = await client.open({
			kind: "proc",
			scope: { kind: "project", dir: isolated.dir },
			key: KEY,
			adopt: child.pid,
			policy: { hold: "persist" },
			lease: false,
			awaitReady: false,
		});
		expect(adopted.unit).toMatchObject({ adopted: true, pids: [child.pid] });
		const realKill = natives.killProcessFamily;
		spyOn(natives, "killProcessFamily").mockImplementation((pids, options) =>
			familyKill(() => realKill(pids, options)),
		);
		await body(client, child.pid);
	} finally {
		mock.restore();
		child?.kill("SIGKILL");
		await child?.exited;
		await client?.request({ op: "shutdown" }).catch(() => undefined);
		client?.close();
		await finished;
		process.title = previousTitle;
		await isolated.dispose();
	}
}

describe.skipIf(process.platform === "win32")("an adopted unit's failed family stop", () => {
	it("accepts a partial family walk after the real kill ends the pinned process", async () => {
		await withAdoptedUnit(
			kill => {
				throw partlyKilled(kill());
			},
			async (client, pid) => {
				const stopped = await client.request({ op: "stop", unit: KEY, timeoutMs: 300 });
				expect(stopped.unit.state).toBe("exited");
				expect(stopped.unit.pids).toEqual([]);
				expect(Process.fromPid(pid)?.status()).not.toBe(ProcessStatus.Running);
			},
		);
	}, 20_000);

	it("rejects a partial family walk when no signal reached the live target", async () => {
		await withAdoptedUnit(
			() => {
				throw partlyKilled(0);
			},
			async (client, pid) => {
				await expect(client.request({ op: "stop", unit: KEY, timeoutMs: 300 })).rejects.toThrow(
					"the walk could not read",
				);
				await expectStillStopping(client, pid);
			},
		);
	}, 20_000);

	it("surfaces a refused family kill without finalizing the unit", async () => {
		await withAdoptedUnit(
			() => {
				throw new Error("family signal refused: Permission denied");
			},
			async (client, pid) => {
				await expect(client.request({ op: "stop", unit: KEY, timeoutMs: 300 })).rejects.toThrow(
					"family signal refused",
				);
				await expectStillStopping(client, pid);
			},
		);
	}, 20_000);

	it("rejects a successful family call that did not end the pinned target", async () => {
		await withAdoptedUnit(
			() => 0,
			async (client, pid) => {
				await expect(client.request({ op: "stop", unit: KEY, timeoutMs: 300 })).rejects.toThrow("did not stop");
				await expectStillStopping(client, pid);
			},
		);
	}, 20_000);

	it("surfaces a refused TERM tree signal instead of swallowing it", async () => {
		await withAdoptedUnit(
			kill => kill(),
			async (client, pid) => {
				const fromPid = Process.fromPid.bind(Process);
				spyOn(Process, "fromPid").mockImplementation(candidate => {
					const target = fromPid(candidate);
					if (target && candidate === pid) {
						spyOn(target, "killTree").mockImplementation(() => {
							throw new Error("TERM signal refused");
						});
					}
					return target;
				});
				await expect(client.request({ op: "stop", unit: KEY, timeoutMs: 300 })).rejects.toThrow(
					"TERM signal refused",
				);
				await expectStillStopping(client, pid);
			},
		);
	}, 20_000);
});

it("retains a recovered live unit after a refused stop and reaps it only after a pinned retry succeeds", async () => {
	const isolated = await IsolatedDaemon.create();
	// This child stays live until signalled; no test waits for its interval.
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], {
		detached: true,
		stdio: ["ignore", "ignore", "ignore"],
	});
	const store = DaemonStore.open(daemonDbPath());
	const table = new UnitTable({
		store,
		modules: [],
		resumed: false,
		leaseGraceMs: 0,
		onLivenessChange() {},
	});
	try {
		const mark = Process.fromPid(child.pid)?.startMark;
		if (mark == null) throw new Error("the recovery fixture cannot pin its child");
		const now = Date.now();
		const policy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" } as const;
		store.saveUnit({
			id: KEY,
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: KEY,
			label: KEY,
			policy,
			proc: {
				application: process.execPath,
				args: ["-e", "setInterval(() => {}, 60_000)"],
				env: {},
				cwd: isolated.dir,
				pty: false,
			},
			snapshot: {
				id: KEY,
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: KEY,
				label: KEY,
				generation: "recovered-generation",
				state: "running",
				pids: [child.pid],
				createdAt: now,
				startedAt: now,
				restartCount: 0,
				outputBytes: 0,
				leases: 0,
				policy,
				supervised: true,
			},
			pid: child.pid,
			pidStartMark: mark,
			outputOffset: 0,
			completion: { capable: false },
			pendingCompletions: [],
		});
		const fromPid = Process.fromPid.bind(Process);
		let refusals = 0;
		// No threshold until the monitor-only window below sets one; no refusal count reaches infinity.
		let monitorAfter = Number.POSITIVE_INFINITY;
		const monitorRetried = Promise.withResolvers<void>();
		const pin = spyOn(Process, "fromPid").mockImplementation(candidate => {
			const target = fromPid(candidate);
			if (target && candidate === child.pid) {
				spyOn(target, "terminate").mockImplementation(() => {
					refusals++;
					if (refusals >= monitorAfter) monitorRetried.resolve();
					return Promise.reject(new Error("recovered stop refused"));
				});
			}
			return target;
		});
		await table.start();
		expect(refusals).toBeGreaterThan(0);
		expect(fromPid(child.pid)?.status()).toBe(ProcessStatus.Running);
		expect(readStoredUnits(daemonDbPath()).find(unit => unit.key === KEY)).toMatchObject({
			pidStartMark: mark,
			snapshot: { state: "running", generation: "recovered-generation", pids: [child.pid] },
		});
		const retained = { state: "running", generation: "recovered-generation", pids: [child.pid] };
		expect((await table.list({ op: "list", kind: "proc", scope: GLOBAL_SCOPE })).units).toContainEqual(
			expect.objectContaining(retained),
		);
		expect((await table.describe({ op: "describe", unit: KEY })).unit).toMatchObject(retained);
		await expect(table.stop({ op: "stop", unit: KEY, timeoutMs: 0 })).rejects.toThrow("recovered stop refused");
		expect((await table.describe({ op: "describe", unit: KEY })).unit).toMatchObject({
			state: "stopping",
			generation: retained.generation,
			pids: retained.pids,
		});
		// No table requests from here until two further native attempts: only the monitor can make them.
		monitorAfter = refusals + 2;
		await monitorRetried.promise;
		expect(fromPid(child.pid)?.status()).toBe(ProcessStatus.Running);
		expect(readStoredUnits(daemonDbPath()).find(unit => unit.key === KEY)).toMatchObject({
			pidStartMark: mark,
			snapshot: { state: "stopping", generation: retained.generation, pids: retained.pids },
		});
		pin.mockRestore();
		await child.exited;
		// Lifting the refusal alone must let that same monitor kill and reap the original generation.
		const reaped = await waitFor(
			() => readStoredUnits(daemonDbPath()).find(unit => unit.key === KEY && unit.snapshot.state === "exited"),
			"the recovered generation to be reaped without another table request",
		);
		expect(reaped.snapshot).toMatchObject({ state: "exited", generation: retained.generation, pids: [] });
		const listed = await table.list({ op: "list", kind: "proc", scope: GLOBAL_SCOPE });
		expect(listed.units.find(unit => unit.key === KEY)).toMatchObject({
			state: "exited",
			generation: "recovered-generation",
			pids: [],
		});
		expect(fromPid(child.pid)?.status()).not.toBe(ProcessStatus.Running);
	} finally {
		mock.restore();
		child.kill("SIGKILL");
		await child.exited;
		await table.shutdown();
		store.close();
		await isolated.dispose();
	}
}, 20_000);
