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
		const lookups = pinSpy.mock.calls.length;
		const killSpy = spyOn(process, "kill").mockReturnValue(true);
		const treeKillSpy = spyOn(natives.Process.prototype, "killTree").mockReturnValue(0);
		try {
			managed.kill("SIGKILL");
			expect(killSpy).not.toHaveBeenCalled();
			expect(treeKillSpy).not.toHaveBeenCalled();
			expect(pinSpy).toHaveBeenCalledTimes(lookups);
		} finally {
			killSpy.mockRestore();
			treeKillSpy.mockRestore();
		}
		// The server refreshes every unit before it serves a list; that refresh must not adopt a mark either.
		await table.refresh();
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

it("can still kill a live managed child after its native wait fails", async () => {
	const realReap = natives.reapChild;
	const reapSpy = spyOn(natives, "reapChild").mockRejectedValue(new Error("wait failed"));
	const child = children.spawnManagedChild({
		application: process.execPath,
		args: ["-e", 'Bun.serve({ port: 0, fetch() { return new Response("ok"); } });'],
		env: {},
		cwd: process.cwd(),
	});
	const pinned = natives.Process.fromPid(child.pid);
	try {
		if (!pinned) throw new Error("the child could not be pinned");
		// The rejected native wait's continuation was queued before this one.
		await Promise.resolve();
		expect(child.running).toBe(false);
		expect(pinned.status()).toBe(natives.ProcessStatus.Running);
		child.kill("SIGKILL");
		expect(await pinned.waitForExit()).toBe(true);
		await child.exited;
	} finally {
		reapSpy.mockRestore();
		if (pinned) pinned.signal(9);
		else process.kill(child.pid, "SIGKILL");
		await realReap(child.pid);
	}
}, 30_000);

it.skipIf(process.platform === "win32")(
	"adopts inherited pipes from a pre-start-mark daemon",
	async () => {
		const isolated = await IsolatedDaemon.create();
		const store = DaemonStore.open(daemonDbPath());
		const proc = {
			application: process.execPath,
			args: [
				"-e",
				`process.stdin.once("data", data => {
			console.log("adopted:" + data.toString().trim()); process.exit(0);
		}); setInterval(() => {}, 60_000);`,
			],
			env: {},
			cwd: isolated.dir,
			pty: false,
		};
		const raw = natives.spawnRaw(proc);
		const pinned = natives.Process.fromPid(raw.pid);
		const table = new UnitTable({ store, modules: [], resumed: true, leaseGraceMs: 5_000, onLivenessChange() {} });
		try {
			const startedAt = pinned?.startTime();
			if (startedAt == null) throw new Error("the inherited child has no start time");
			const key = "legacy-exec-child";
			const policy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" } as const;
			const now = Date.now();
			// A pre-mark daemon's record: a start time, no `snapshot.processStart`.
			store.saveUnit({
				id: key,
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key,
				label: key,
				policy,
				proc,
				pid: raw.pid,
				pidStartedAt: startedAt,
				childFds: { kind: "pipe", stdin: raw.stdin, stdout: raw.stdout, stderr: raw.stderr },
				snapshot: {
					id: key,
					kind: "proc",
					scope: GLOBAL_SCOPE,
					key,
					label: key,
					policy,
					generation: "legacy-generation",
					state: "running",
					pids: [raw.pid],
					createdAt: now,
					startedAt: now,
					restartCount: 0,
					outputBytes: 0,
					leases: 0,
					supervised: true,
				},
				outputOffset: 0,
				completion: { capable: false },
				pendingCompletions: [],
			});
			store.setMeta("inherited_fds", JSON.stringify([raw.stdin, raw.stdout, raw.stderr]));
			await table.start();
			const ref = { kind: "proc", scope: GLOBAL_SCOPE, key };
			await table.send({ op: "send", unit: ref, data: "hello\n" });
			const exited = await table.wait({ op: "wait", unit: ref, for: "exit", timeoutMs: 5_000 });
			expect(exited.matched).toBe(true);
			expect(exited.unit.exitCode).toBe(0);
			const logs = await table.logs({
				op: "logs",
				unit: ref,
				lines: 10,
				head: false,
				follow: false,
				timeoutMs: 0,
			});
			expect(logs.text).toContain("adopted:hello");
		} finally {
			if (pinned?.status() === natives.ProcessStatus.Running) pinned.killTree(9);
			await natives.reapChild(raw.pid).catch(() => undefined);
			await table.shutdown();
			store.close();
			await isolated.dispose();
		}
	},
	30_000,
);
