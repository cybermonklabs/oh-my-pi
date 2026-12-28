// Integration test: a real daemon re-execs itself in place (same pid, new image) and must carry its
// `survive: "exec"` units across. Progress is observed by polling with a deadline.
//
// The upgrade seam: the daemon re-execs when a client's hello presents a build newer than its own
// (`compareDaemonBuilds`, server.ts `#upgrade`). `DaemonClient` always sends this process's own
// `daemonBuildId()`, so the newer/older clients here speak the documented wire protocol directly
// (hello line, then `{ id, op }` requests) with a chosen build string and this checkout's entry as
// `exe`, which is exactly what a newer install's client sends.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { readDaemonLedger } from "../../src/daemon/ledger";
import { daemonDbPath, daemonEndpoint, daemonTokenPath, unitLogDir } from "../../src/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	type DaemonClient,
	type DaemonHello,
	GLOBAL_SCOPE,
	projectScope,
	type UnitSnapshot,
} from "../../src/daemon/protocol";
import { readStoredUnits } from "../../src/daemon/store";
import { openDaemonTouch } from "../../src/daemon/touch-client";
import { resolveCliEntryCmd } from "../../src/subprocess/worker-client";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

let harness: IsolatedDaemon;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

// Past the harness's 10s lock wait: a daemon stuck mid-exec is killed before the next test swaps
// `OMP_DAEMON_DIR`, instead of a timed-out teardown restoring the env and removing the dir under it.
afterEach(async () => {
	await harness.dispose();
}, 30_000);

/** A persistent `/bin/sh -c script` unit with the parent's env, tracked for cleanup. */
async function openUnit(
	client: DaemonClient,
	key: string,
	script: string,
	pty: boolean,
	survive: "exec" | "none" = "exec",
): Promise<UnitSnapshot> {
	const env: Record<string, string> = {};
	for (const name in process.env) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	const proc = { application: "/bin/sh", args: ["-c", script], env, cwd: harness.dir, pty };
	const { unit } = await client.open({
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key,
		proc,
		policy: { hold: "persist", survive },
	});
	harness.track(...unit.pids);
	return unit;
}

type WireResponse = { id?: string; ok?: boolean; result?: unknown; error?: string };

/** A control connection that presents `build` in its hello. */
async function wireClient(build: string) {
	const token = (await fs.readFile(daemonTokenPath(), "utf8")).trim();
	const conn = await IpcConnection.connect(daemonEndpoint(), { framing: "lines", timeoutMs: 2_000 });
	const responses = new Map<string, WireResponse>();
	const welcome = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	let welcomed = false;
	conn.start(
		line => {
			const message = JSON.parse(line) as WireResponse;
			if (welcomed) {
				if (typeof message.id === "string") responses.set(message.id, message);
			} else {
				welcomed = true;
				if ("error" in message) welcome.reject(new Error(String(message.error)));
				else welcome.resolve();
			}
		},
		() => {
			if (!welcomed) welcome.reject(new Error("closed during hello"));
			closed.resolve();
		},
	);
	const hello: DaemonHello = {
		v: DAEMON_PROTOCOL_VERSION,
		token,
		client: { pid: process.pid, build, exe: resolveCliEntryCmd() },
	};
	conn.send(JSON.stringify(hello));
	await welcome.promise;
	return {
		closed: closed.promise,
		close: () => conn.destroy(),
		async request(op: Record<string, unknown>): Promise<unknown> {
			const id = crypto.randomUUID();
			conn.send(JSON.stringify({ id, ...op }));
			const response = await waitFor(() => responses.get(id), `${String(op.op)} response`);
			if (!response.ok) throw new Error(response.error);
			return response.result;
		},
	};
}

/** Have a newer-build client trigger the re-exec, then return a client of the re-exec'd daemon. */
async function upgradeToNewer(): Promise<DaemonClient> {
	// The shared client must not race the re-exec gap by spawning a second daemon.
	await closeDaemonClient();
	const newer = await wireClient("999.0.0+1");
	try {
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: true });
		await newer.closed;
	} finally {
		newer.close();
	}
	return waitFor(() => probeDaemon(), "the re-exec'd daemon to answer");
}

async function logText(client: DaemonClient, id: string): Promise<string> {
	return (await client.request({ op: "logs", unit: id, lines: 1_000, head: false, follow: false, timeoutMs: 0 })).text;
}

async function waitForLog(client: DaemonClient, id: string, needle: string): Promise<void> {
	await waitFor(async () => (await logText(client, id)).includes(needle), `${JSON.stringify(needle)} in unit output`);
}

async function byId(client: DaemonClient, id: string): Promise<UnitSnapshot> {
	return (await client.request({ op: "describe", unit: id })).unit;
}

function procStat(pid: number) {
	try {
		const data = fsSync.readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = data.slice(data.lastIndexOf(")") + 2).split(" ");
		return { state: fields[0], parent: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

for (const scenario of [
	"without upgrading",
	"after a wire upgrade",
	"with an unreadable census",
	"without its fd record",
	"without its fd record or start mark",
	"without its fd record or start mark during stop",
] as const) {
	it.skipIf(process.platform !== "linux")(
		`exec-surviving pipe leader: ${scenario}`,
		async () => {
			const refuseFds = scenario.startsWith("without its fd record");
			const markless = scenario.startsWith("without its fd record or start mark");
			let active = await daemonClient();
			const daemon = active.welcome.daemon;
			harness.track(daemon.pid);
			const { unit } = await active.request({
				op: "open",
				kind: "proc",
				scope: projectScope(harness.dir),
				key: "pipe-reap",
				proc: {
					application: "/bin/sh",
					args: ["-c", 'sleep 90 & echo "$!" > worker; while [ ! -f leave ]; do sleep 0.04; done'],
					env: { PATH: "/usr/bin:/bin" },
					cwd: harness.dir,
					pty: false,
				},
				policy: { hold: "persist", survive: "exec" },
				lease: false,
			});
			const leader = unit.pids[0]!;
			harness.track(leader);
			const worker = await waitFor(async () => {
				const file = await fs
					.readFile(path.join(harness.dir, "worker"), "utf8")
					.catch((error: NodeJS.ErrnoException) => {
						if (error.code !== "ENOENT") throw error;
					});
				return Number(file) || undefined;
			}, "worker PID");
			harness.track(worker);
			const workerRef = Process.fromPid(worker);
			try {
				const identity = procStat(worker);
				expect(identity?.group).toBe(leader);
				expect(workerRef?.status()).toBe(ProcessStatus.Running);
				await Bun.write(path.join(harness.dir, "leave"), "");
				const held = await waitFor(() => {
					const stat = procStat(leader);
					return stat?.state === "Z" ? stat : undefined;
				}, "unreaped pipe leader");
				expect(held.parent).toBe(daemon.pid);
				expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 1 });
				if (refuseFds) {
					using db = new Database(daemonDbPath());
					db.run(`CREATE TRIGGER refuse_pipe_fds BEFORE INSERT ON units
					WHEN NEW.key = 'pipe-reap' AND NEW.child_fds IS NOT NULL
					BEGIN SELECT RAISE(ABORT, 'test refused fd publication'); END`);
					if (markless) {
						db.run("UPDATE units SET snapshot = json_remove(snapshot, '$.processStart') WHERE id = ?", [unit.id]);
					}
					if (scenario === "without its fd record or start mark") {
						db.run(`CREATE TRIGGER omit_inherited_starts BEFORE INSERT ON meta
							WHEN NEW.key = 'inherited_pipe_starts' AND NEW.value <> '[]'
							BEGIN SELECT RAISE(IGNORE); END`);
					}
				}
				if (scenario !== "without upgrading") {
					active = await upgradeToNewer();
					expect(active.welcome.daemon.pid).toBe(daemon.pid);
					expect(active.welcome.daemon.startedAt).not.toBe(daemon.startedAt);
				}
				if (scenario === "with an unreadable census" || refuseFds) {
					const exit = await active.request({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 450 });
					expect(exit).toMatchObject({
						matched: false,
						unit: { state: "running", pids: [leader] },
					});
					expect(procStat(leader)).toEqual(held);
					expect(procStat(worker)).toMatchObject({ group: leader, start: identity?.start });
					expect(workerRef!.status()).toBe(ProcessStatus.Running);
					if (markless) {
						const inherited = readStoredUnits(daemonDbPath()).find(row => row.id === unit.id);
						expect(inherited?.pid).toBe(leader);
						expect(inherited?.pidStartedAt).toBeGreaterThan(0);
						expect(inherited?.snapshot.processStart).toBeUndefined();
						expect(inherited?.childFds).toBeUndefined();
						expect(readDaemonLedger()).toMatchObject({ readable: false, reason: expect.stringMatching(/\S/) });
					} else {
						expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 1 });
					}
					const readDir = fsSync.readdirSync;
					const fault = spyOn(fsSync, "readdirSync").mockImplementation(((...args: [string]) => {
						if (args[0] === "/proc")
							throw Object.assign(new Error("test could not enumerate /proc"), { code: "EMFILE" });
						return readDir(...args);
					}) as typeof fsSync.readdirSync);
					try {
						expect(readDaemonLedger()).toMatchObject({ readable: false, reason: expect.any(String) });
					} finally {
						fault.mockRestore();
					}
					if (scenario === "with an unreadable census") return;
				}
				expect(workerRef!.status()).toBe(ProcessStatus.Running);
				expect(procStat(worker)).toMatchObject({ group: leader, start: identity?.start });
				if (scenario === "without its fd record or start mark during stop") {
					await active.request({ op: "stop", unit: unit.id, timeoutMs: 3_000 });
				} else {
					expect(workerRef!.signal(os.constants.signals.SIGKILL)).toBe(true);
				}
				expect(await workerRef!.waitForExit({ timeoutMs: 5_000 })).toBe(true);
				const waited = await active.request({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 3_000 });
				const stored = readStoredUnits(daemonDbPath()).find(row => row.id === unit.id);
				expect({
					wire: waited.unit.state,
					stored: stored?.snapshot.state,
					matched: waited.matched,
					leader: procStat(leader),
				}).toEqual({
					wire: "exited",
					stored: "exited",
					matched: true,
					leader: undefined,
				});
				expect(stored?.snapshot.pids).toEqual([]);
				if (refuseFds) expect(stored?.childFds).toBeUndefined();
				else expect(stored?.snapshot.exitCode).toBe(0);
				expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 0 });
			} finally {
				if (workerRef?.status() === ProcessStatus.Running) workerRef.signal(os.constants.signals.SIGKILL);
				active.close();
			}
		},
		60_000,
	);
}

it.skipIf(process.platform !== "linux")(
	"stopping a stale markless pipe leaves a different child with the recycled PID running",
	async () => {
		let active = await daemonClient();
		const daemon = active.welcome.daemon;
		harness.track(daemon.pid);
		const launch = async (key: string) => {
			const { unit } = await active.request({
				op: "open",
				kind: "proc",
				scope: projectScope(harness.dir),
				key,
				proc: { application: "/bin/sleep", args: ["90"], env: {}, cwd: harness.dir, pty: false },
				policy: { hold: "persist", survive: "exec" },
				lease: false,
			});
			harness.track(...unit.pids);
			return unit;
		};
		try {
			using db = new Database(daemonDbPath());
			const stale = await launch("stale-pipe");
			const oldPid = stale.pids[0]!;
			const old = procStat(oldPid)!;
			db.run(`CREATE TRIGGER refuse_terminal BEFORE INSERT ON units
				WHEN NEW.key = 'stale-pipe' AND NEW.pid IS NULL
				BEGIN SELECT RAISE(ABORT, 'test refused terminal publication'); END`);
			expect(Process.fromPid(oldPid)?.signal(os.constants.signals.SIGKILL)).toBe(true);
			const exited = await active.request({ op: "wait", unit: stale.id, for: "exit", timeoutMs: 5_000 });
			expect(exited.matched).toBe(true);
			expect(procStat(oldPid)).toBeUndefined();
			expect(readStoredUnits(daemonDbPath()).find(row => row.id === stale.id)).toMatchObject({
				pid: oldPid,
				snapshot: { state: "running" },
			});

			const replacement = await launch("replacement-pipe");
			const pid = replacement.pids[0]!;
			const child = Process.fromPid(pid)!;
			const identity = procStat(pid)!;
			expect(identity).toMatchObject({ parent: daemon.pid, group: pid });
			expect(identity.start).not.toBe(old.start);
			// Model the kernel reassigning the number before the stale row's clock window expires.
			db.run(
				`UPDATE units SET pid=?, pid_started_at=?,
					snapshot=json_set(json_remove(snapshot, '$.processStart'), '$.pids', json_array(?)) WHERE id=?`,
				[pid, child.startTime()! - 1, pid, stale.id],
			);
			active = await upgradeToNewer();
			expect(active.welcome.daemon.pid).toBe(daemon.pid);
			expect(active.welcome.daemon.startedAt).not.toBe(daemon.startedAt);
			expect(await byId(active, stale.id)).toMatchObject({ state: "running", pids: [pid] });
			db.run("DROP TRIGGER refuse_terminal");

			await active.request({ op: "stop", unit: stale.id, timeoutMs: 350 });
			expect(child.status()).toBe(ProcessStatus.Running);
			expect(procStat(pid)).toMatchObject({ start: identity.start, group: pid, parent: daemon.pid });
			expect(readDaemonLedger()).toMatchObject({ readable: false, reason: expect.stringMatching(/\S/) });

			await active.request({ op: "stop", unit: replacement.id, timeoutMs: 3_000 });
			const settled = await active.request({ op: "wait", unit: stale.id, for: "exit", timeoutMs: 3_000 });
			expect(settled).toMatchObject({ matched: true, unit: { state: "exited" } });
			expect(procStat(pid)).toBeUndefined();
			expect(readDaemonLedger()).toEqual({ readable: true, liveProjectUnits: 0 });
		} finally {
			active.close();
		}
	},
	60_000,
);

/** Counter values of the `tick:N` lines in `text`, in log order. */
function ticks(text: string): number[] {
	return Array.from(text.matchAll(/^tick:(\d+)\r?$/gm), match => Number(match[1]));
}

async function lastTick(client: DaemonClient, id: string): Promise<number> {
	return ticks(await logText(client, id)).at(-1) ?? 0;
}

it("declines an upgrade as busy while a touch route is open, and accepts it once the route closes", async () => {
	const route = await openDaemonTouch("step");
	if (!route) throw new Error("Daemon touch route unavailable");
	const newer = await wireClient("999.0.0+1");
	try {
		// A newer client must be able to tell "come back later" from "not newer".
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "busy" });
		route.close();
		// The revoke reaches the broker asynchronously; until then the daemon still answers busy.
		await waitFor(async () => {
			const result = (await newer.request({ op: "upgrade" })) as { reexec: boolean; reason?: string };
			if (!result.reexec) expect(result.reason).toBe("busy");
			return result.reexec;
		}, "the daemon to accept the upgrade");
		await newer.closed;
	} finally {
		newer.close();
	}
});

describe.skipIf(process.platform === "win32")("daemon in-place re-exec", () => {
	it("keeps exec-surviving units, their state and logs across an upgrade, loses and repeats no streamed output, and never downgrades", async () => {
		const client = await daemonClient();
		const daemonPid = client.welcome.daemon.pid;
		const firstStartedAt = client.welcome.daemon.startedAt;
		harness.track(daemonPid);

		const counter = await openUnit(
			client,
			"counter",
			'n=0; while read line; do n=$((n+1)); echo "$n:$line"; done',
			false,
		);
		const pty = await openUnit(client, "pty", 'while read line; do echo "pty:$line"; done', true);
		const doomed = await openUnit(client, "doomed", "exec sleep 600", false, "none");
		const ticker = 'n=0; while :; do n=$((n+1)); echo "tick:$n"; sleep 0.002; done';
		const tickers = [
			await openUnit(client, "ticker-pipe", ticker, false),
			await openUnit(client, "ticker-pty", ticker, true),
		];

		await client.request({ op: "send", unit: counter.id, data: "a\n" });
		await waitForLog(client, counter.id, "1:a");
		await client.request({ op: "send", unit: pty.id, data: "before\n" });
		await waitForLog(client, pty.id, "pty:before");
		for (const unit of tickers) await waitFor(async () => (await lastTick(client, unit.id)) >= 20, "ticks before");
		const counterLog = path.join(unitLogDir(counter.id), "output.log");
		const logInode = (await fs.stat(counterLog)).ino;

		// Upgrade while the tickers keep printing.
		const after = await upgradeToNewer();
		try {
			expect(after.welcome.daemon.pid).toBe(daemonPid);
			// A new image answered, not the old one.
			expect(after.welcome.daemon.startedAt).not.toBe(firstStartedAt);

			for (const before of [counter, pty]) {
				expect(await byId(after, before.id)).toMatchObject({
					state: "running",
					pids: before.pids,
					generation: before.generation,
				});
			}
			expect(["exited", "failed"]).toContain((await byId(after, doomed.id)).state);
			await waitFor(() => !isAlive(doomed.pids[0]), "the survive:none unit's process to exit");

			// The same shell process keeps counting: its pipes crossed the exec.
			await after.request({ op: "send", unit: counter.id, data: "b\n" });
			await waitForLog(after, counter.id, "2:b");
			expect((await fs.stat(counterLog)).ino).toBe(logInode);
			const logged = await fs.readFile(counterLog, "utf8");
			expect(logged.indexOf("1:a\n")).toBeGreaterThanOrEqual(0);
			expect(logged.indexOf("2:b\n")).toBeGreaterThan(logged.indexOf("1:a\n"));

			await after.request({ op: "send", unit: pty.id, data: "after\n" });
			await waitForLog(after, pty.id, "pty:after");

			for (const unit of tickers) {
				const resumedAt = await lastTick(after, unit.id);
				// Output printed after the exec reaches the log too.
				await waitFor(async () => (await lastTick(after, unit.id)) >= resumedAt + 20, "ticks after");
				await after.request({ op: "stop", unit: unit.id, timeoutMs: 5_000 });
				await waitFor(
					async () => ["exited", "failed"].includes((await byId(after, unit.id)).state),
					"the unit to stop",
				);
				const values = ticks(await fs.readFile(path.join(unitLogDir(unit.id), "output.log"), "utf8"));
				expect(values.length).toBeGreaterThan(40);
				expect(values).toEqual(Array.from({ length: values.length }, (_, index) => index + 1));
			}

			const older = await wireClient("0.0.1+1");
			try {
				expect(await older.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "not-newer" });
				// Still the same image, still serving the older client.
				expect(await older.request({ op: "ping" })).toMatchObject({ pid: daemonPid });
			} finally {
				older.close();
			}
			const still = await probeDaemon();
			try {
				expect(still?.welcome.daemon.startedAt).toBe(after.welcome.daemon.startedAt);
			} finally {
				still?.close();
			}
		} finally {
			after.close();
		}
	}, 90_000);
});
