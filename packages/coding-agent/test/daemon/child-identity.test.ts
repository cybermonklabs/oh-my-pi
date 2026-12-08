import { expect, it, spyOn } from "bun:test";
import * as natives from "@oh-my-pi/pi-natives";
import * as children from "../../src/daemon/children";
import type { ManagedChild } from "../../src/daemon/module";
import { daemonDbPath } from "../../src/daemon/paths";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { UnitTable } from "../../src/daemon/units";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

it("never adopts a reused pid while its reaped pipe child's output is still draining", async () => {
	const isolated = await IsolatedDaemon.create();
	const neighbor = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000);"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	isolated.track(neighbor.pid);
	const store = DaemonStore.open(daemonDbPath());
	const table = new UnitTable({ store, modules: [], resumed: false, leaseGraceMs: 5_000, onLivenessChange() {} });
	await table.start();
	const ref = { kind: "proc", scope: GLOBAL_SCOPE, key: "draining-child" };
	const spawned: { child?: ManagedChild } = {};
	let recycled = false;
	let holdCloses = true;
	const closes: Array<() => void> = [];
	const realStart = natives.FdStream.prototype.start;
	const streamSpy = spyOn(natives.FdStream.prototype, "start").mockImplementation(function (
		this: natives.FdStream,
		onChunk,
		onClose,
	) {
		realStart.call(this, onChunk, reason => {
			if (holdCloses) closes.push(() => onClose(reason));
			else onClose(reason);
		});
	});
	const realSpawn = children.spawnManagedChild;
	const spawnSpy = spyOn(children, "spawnManagedChild").mockImplementation(spec => {
		const child = realSpawn(spec);
		spawned.child = child;
		return child;
	});
	const realFromPid = natives.Process.fromPid.bind(natives.Process);
	const pinSpy = spyOn(natives.Process, "fromPid").mockImplementation(pid => {
		if (pid === process.pid || pid === neighbor.pid) return realFromPid(pid);
		// No mark at spawn. After reaping, the old number names another live child
		// of this same daemon; no real kernel PID recycling is needed for the test.
		return recycled ? realFromPid(neighbor.pid) : null;
	});
	const reaped = Promise.withResolvers<void>();
	const realReap = natives.reapChild;
	const reapSpy = spyOn(natives, "reapChild").mockImplementation(pid => {
		const waiting = realReap(pid);
		void waiting.then(() => {
			// RawManagedChild's await continuation runs before this observation.
			queueMicrotask(reaped.resolve);
		}, reaped.reject);
		return waiting;
	});
	try {
		const opened = await table.open(
			{ client: { connectionId: "identity-test", pid: process.pid, build: "" }, closed: false, send() {} },
			{
				...ref,
				proc: {
					application: process.execPath,
					args: ["-e", "process.stdin.once('data', () => process.exit(0)); setInterval(() => {}, 60_000);"],
					env: {},
					cwd: isolated.dir,
					pty: false,
				},
				policy: { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
				lease: false,
				awaitReady: false,
			},
		);
		const managed = spawned.child;
		if (!managed) throw new Error("the pipe child was not spawned");
		expect(opened.unit.pids).toEqual([managed.pid]);
		expect(managed.running).toBe(true);
		expect(store.loadUnits().find(unit => unit.key === ref.key)?.snapshot.processStart).toBeUndefined();
		let settled = false;
		void managed.exited.then(() => {
			settled = true;
		});
		expect(managed.write("exit\n")).toBe(true);
		await reaped.promise;
		// The real native waiter has reaped the child, but the held close callbacks
		// keep its output-drain promise (and UnitTable's runtime.child) unsettled.
		expect(managed.running).toBe(false);
		expect(settled).toBe(false);
		recycled = true;
		await table.list({ op: "list" });
		expect(store.loadUnits().find(unit => unit.key === ref.key)?.snapshot.processStart).toBeUndefined();
		await expect(table.send({ op: "send", unit: ref, signal: "SIGTERM" })).rejects.toThrow("cannot be pinned");
		expect(realFromPid(neighbor.pid)?.status()).toBe(natives.ProcessStatus.Running);
	} finally {
		holdCloses = false;
		for (const close of closes) close();
		pinSpy.mockRestore();
		spawned.child?.kill("SIGKILL");
		await spawned.child?.exited;
		reapSpy.mockRestore();
		spawnSpy.mockRestore();
		streamSpy.mockRestore();
		await table.shutdown();
		store.close();
		neighbor.kill("SIGKILL");
		await neighbor.exited;
		await isolated.dispose();
	}
}, 30_000);
