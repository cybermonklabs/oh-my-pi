import { expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import * as fs from "@oh-my-pi/pi-utils/fs-promises";
import { daemonDbPath } from "../../src/daemon/paths";
import { DAEMON_RESUME_LEASE_GRACE_MS, GLOBAL_SCOPE, type OpenRequest } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

it("does not idle-stop a detached process adopted while its output refresh was waiting", async () => {
	const harness = await IsolatedDaemon.create();
	const store = DaemonStore.open(daemonDbPath());
	const table = new UnitTable({
		store,
		modules: [],
		resumed: false,
		leaseGraceMs: DAEMON_RESUME_LEASE_GRACE_MS,
		onLivenessChange() {},
	});
	const connection: UnitConnection = {
		client: { connectionId: "idle-race", pid: process.pid, build: "" },
		closed: false,
		send() {},
	};
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const open = fs.open;
	let restore: (() => void) | undefined;
	try {
		await table.start();
		const request: OpenRequest = {
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "idle-race",
			proc: {
				application: process.execPath,
				args: ["-e", "setInterval(() => {}, 1000)"],
				cwd: harness.dir,
				env: {},
				pty: false,
			},
			policy: { hold: "leases", idleMs: 0, survive: "detached" },
		};
		const original = await table.open(connection, request);
		harness.track(...original.unit.pids);
		await table.describe({ op: "describe", unit: original.unit.id });
		const log = path.join(harness.dir, "units", original.unit.id, "output.log");
		let gated = false;
		const read = spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			if (!gated && String(file) === log) {
				gated = true;
				entered.resolve();
				await finish.promise;
			}
			return open(file, flags, mode);
		});
		restore = () => read.mockRestore();
		vi.useFakeTimers();
		table.release(connection, original.lease!);
		// Advance only the idle timer; restore real timers before any native read or wait is awaited.
		vi.advanceTimersByTime(1);
		vi.useRealTimers();
		await entered.promise;
		const adopter = await table.open(connection, {
			...request,
			unitId: original.unit.id,
			generation: original.unit.generation,
		});
		finish.resolve();
		const current = await table.describe({ op: "describe", unit: original.unit.id });
		expect(current.unit).toMatchObject({
			state: "running",
			leases: 1,
			generation: original.unit.generation,
			pids: original.unit.pids,
		});
		expect((await table.wait({ op: "wait", unit: original.unit.id, for: "exit", timeoutMs: 0 })).matched).toBe(false);
		table.release(connection, adopter.lease!);
	} finally {
		finish.resolve();
		restore?.();
		vi.useRealTimers();
		await table.shutdown();
		store.close();
		await harness.dispose();
	}
}, 30_000);
