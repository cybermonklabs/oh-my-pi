/**
 * IsolatedDaemon's own setup and teardown when a shared connection, the daemon or the system does not answer. Both
 * run in hooks, so each must end within a hook's default 5 s, leave no daemon, dir or env behind, and kill no
 * process the fixture did not start or a test did not hand it.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, type IpcConnection, IpcServer, Process } from "@oh-my-pi/pi-natives";
import { daemonBuildId } from "../../src/daemon/build";
import * as clientModule from "../../src/daemon/client";
import { closeDaemonClient, daemonClient, type DaemonSpawner } from "../../src/daemon/client";
import * as launchModule from "../../src/daemon/launch";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_PROTOCOL_VERSION, DAEMON_TCP_ENV, DAEMON_WORKER_ARG } from "../../src/daemon/protocol";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

/** Under Bun's default 5 s for a hook. */
const HOOK_BUDGET_MS = 4_500;

/** The IsolatedDaemon dirs in the system temp dir. */
function isolatedDirs(): string[] {
	return fs
		.readdirSync(os.tmpdir())
		.filter(name => name.startsWith("omp-dmn-"))
		.sort();
}

/**
 * The processes of this user that run an omp daemon whose daemon dir is `dir`, by their arguments and environment.
 * Linux only: elsewhere the list is empty.
 */
function daemonsIn(dir: string): number[] {
	if (process.platform !== "linux") return [];
	const found: number[] = [];
	for (const name of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		try {
			if (!fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").includes(DAEMON_WORKER_ARG)) continue;
			const environ = fs.readFileSync(`/proc/${name}/environ`, "utf8").split("\0");
			if (environ.includes(`${DAEMON_DIR_ENV}=${dir}`)) found.push(Number(name));
		} catch {
			// Gone, or another user's.
		}
	}
	return found;
}

/** Whether `pid` has exited: it is gone, or on Linux a zombie its parent has not reaped yet. */
function exited(pid: number): boolean {
	if (!isAlive(pid)) return true;
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2] === "Z";
	} catch {
		return false;
	}
}

/** What `promise` settled with: "ok", or the rejection's text. */
function outcomeOf(promise: Promise<unknown>): Promise<string> {
	return promise.then(
		() => "ok",
		(error: unknown) => String(error),
	);
}

/**
 * Listens on the current dir's daemon endpoint. With `welcome` it greets each connection with it; without, it greets
 * none. It answers no request. Stopped by the test's cleanup. Returns how many connections it accepted so far.
 */
async function silentDaemon(welcome: object | undefined, cleanups: Array<() => unknown>): Promise<() => number> {
	const sockets = new Set<IpcConnection>();
	let accepted = 0;
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, socket => {
		accepted++;
		sockets.add(socket);
		let greeted = false;
		socket.start(
			() => {
				if (greeted || !welcome) return;
				greeted = true;
				socket.send(JSON.stringify(welcome));
			},
			() => sockets.delete(socket),
		);
	});
	cleanups.push(() => {
		for (const socket of sockets) socket.destroy();
		server.close();
	});
	return () => accepted;
}

/** Runs `body` with `process.platform` reading `platform`, as the code under it sees the system. */
async function asPlatform<T>(platform: string, body: () => Promise<T>): Promise<T> {
	const own = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
	try {
		return await body();
	} finally {
		if (own) Object.defineProperty(process, "platform", own);
		else Reflect.deleteProperty(process, "platform");
	}
}

describe.skipIf(process.platform === "win32")("IsolatedDaemon", () => {
	const cleanups: Array<() => unknown> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	it("create() gives up within a hook's time while a shared connection is still being made, and sets nothing", async () => {
		// The shared connection dials an endpoint that accepts and never greets: it waits there for the client's hello
		// timeout, where a close does not reach it.
		const stallDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stall-"));
		const previous = process.env[DAEMON_DIR_ENV];
		cleanups.push(() => {
			if (previous === undefined) delete process.env[DAEMON_DIR_ENV];
			else process.env[DAEMON_DIR_ENV] = previous;
			fs.rmSync(stallDir, { recursive: true, force: true });
		});
		process.env[DAEMON_DIR_ENV] = stallDir;
		const accepted = await silentDaemon(undefined, cleanups);
		const connecting = daemonClient().then(
			() => "connected",
			() => "failed",
		);
		await waitFor(() => accepted() > 0, "the shared connection to reach the endpoint");
		const before = isolatedDirs();

		const started = Date.now();
		const outcome = await IsolatedDaemon.create().then(
			harness => {
				cleanups.push(() => harness.dispose());
				return "created";
			},
			(error: unknown) => String(error),
		);

		expect(Date.now() - started).toBeLessThan(HOOK_BUDGET_MS);
		expect(outcome).toContain("still being made");
		// Nothing is set after it gave up, also once that connection ends.
		expect(await connecting).toBe("failed");
		expect(process.env[DAEMON_DIR_ENV]).toBe(stallDir);
		expect(isolatedDirs()).toEqual(before);
	}, 30_000);

	for (const giveUp of ["its time ends", "its signal fires"] as const) {
		it(`create() returns when ${giveUp} while its dir is being made, sets nothing, and removes that dir once made`, async () => {
			// The dir takes longer to make than the caller waits, as when its hook times out meanwhile.
			const realMkdtemp = fsp.mkdtemp;
			const made: string[] = [];
			const slow = spyOn(fsp, "mkdtemp").mockImplementation((async (prefix: string) => {
				await Bun.sleep(1_000);
				const dir = await realMkdtemp(prefix);
				made.push(dir);
				return dir;
			}) as typeof fsp.mkdtemp);
			cleanups.push(() => {
				slow.mockRestore();
				for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
			});
			const previous = process.env[DAEMON_DIR_ENV];
			const before = isolatedDirs();
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 150);
			cleanups.push(() => clearTimeout(timer));

			const started = performance.now();
			const outcome = await IsolatedDaemon.create(
				giveUp === "its time ends" ? { timeoutMs: 150 } : { signal: controller.signal },
			).then(
				harness => {
					cleanups.push(() => harness.dispose());
					return "created";
				},
				(error: unknown) => String(error),
			);
			const took = performance.now() - started;

			// It does not wait for the dir: a hook that gave up gets its answer at once.
			expect(took).toBeLessThan(600);
			expect(outcome).toContain("No isolated daemon was set up");
			expect(process.env[DAEMON_DIR_ENV]).toBe(previous);
			await waitFor(
				() => made.length === 1 && !fs.existsSync(made[0]),
				"the late dir to be made and removed",
				5_000,
			);
			expect(isolatedDirs()).toEqual(before);
		}, 30_000);
	}

	it("create() with a signal that fired already rejects, and leaves a live shared connection open and the env as it was", async () => {
		const harness = await IsolatedDaemon.create();
		cleanups.push(() => harness.dispose());
		const shared = daemonClient();
		await shared;
		const dir = process.env[DAEMON_DIR_ENV];
		const tcp = process.env[DAEMON_TCP_ENV];
		const before = isolatedDirs();
		const controller = new AbortController();
		controller.abort();

		const outcome = await outcomeOf(IsolatedDaemon.create({ signal: controller.signal }));

		expect(outcome).toContain("No isolated daemon was set up: its signal fired");
		// The same shared connection, not closed: a close would have dropped it, and the next call would dial anew.
		expect(daemonClient()).toBe(shared);
		expect(process.env[DAEMON_DIR_ENV]).toBe(dir);
		expect(process.env[DAEMON_TCP_ENV]).toBe(tcp);
		expect(isolatedDirs()).toEqual(before);
	}, 30_000);

	const stoppedDaemonFaults: Array<[string, () => () => void]> = [
		["", () => () => {}],
		[
			" when the lock check throws",
			() => {
				const broken = spyOn(FileLock, "isHeld").mockImplementation(() => {
					throw new Error("the lock cannot be read");
				});
				return () => broken.mockRestore();
			},
		],
	];
	for (const [fault, inject] of stoppedDaemonFaults) {
		it(`dispose() kills a daemon that answers nothing${fault}, and removes its dir, within a hook's time`, async () => {
			const harness = await IsolatedDaemon.create();
			const daemon = (await daemonClient()).welcome.daemon.pid;
			await closeDaemonClient();
			cleanups.push(() => {
				if (!exited(daemon)) process.kill(daemon, "SIGKILL");
			});
			// Stopped, it keeps its lock and its socket, and a probe's hello waits out the client's timeout.
			process.kill(daemon, "SIGSTOP");
			cleanups.push(inject());

			const started = Date.now();
			const outcome = await outcomeOf(harness.dispose());

			expect(Date.now() - started).toBeLessThan(HOOK_BUDGET_MS);
			expect(outcome).toBe("ok");
			await waitFor(() => exited(daemon), `pid ${daemon} to exit`, 1_000).catch(() => {});
			expect(exited(daemon)).toBe(true);
			expect(fs.existsSync(harness.dir)).toBe(false);
		}, 60_000);
	}

	it("dispose() kills a daemon that answers nothing where no process can be found by its environment, as on macOS", async () => {
		const harness = await IsolatedDaemon.create();
		const daemon = (await daemonClient()).welcome.daemon.pid;
		await closeDaemonClient();
		cleanups.push(() => {
			if (!exited(daemon)) process.kill(daemon, "SIGKILL");
		});
		// It also never greets, and its launch claim went when it started.
		process.kill(daemon, "SIGSTOP");

		const started = Date.now();
		const outcome = await asPlatform("darwin", () => outcomeOf(harness.dispose()));

		expect(Date.now() - started).toBeLessThan(HOOK_BUDGET_MS);
		expect(outcome).toBe("ok");
		await waitFor(() => exited(daemon), `pid ${daemon} to exit`, 1_000).catch(() => {});
		expect(exited(daemon)).toBe(true);
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 60_000);

	it("dispose() leaves the process a daemon's welcome names running, within a hook's time", async () => {
		const harness = await IsolatedDaemon.create();
		// Not the fixture's: whatever greets on the endpoint can name any pid.
		const named = Bun.spawn(["sleep", "60"]);
		cleanups.push(() => named.kill("SIGKILL"));
		await Bun.write(daemonTokenPath(), "token");
		await silentDaemon(
			{ v: DAEMON_PROTOCOL_VERSION, daemon: { pid: named.pid, startedAt: 1, build: daemonBuildId() }, caps: {} },
			cleanups,
		);

		const started = Date.now();
		const outcome = await outcomeOf(harness.dispose());

		expect(Date.now() - started).toBeLessThan(HOOK_BUDGET_MS);
		expect(outcome).toBe("ok");
		await Bun.sleep(100);
		expect(named.signalCode).toBeNull();
		expect(exited(named.pid)).toBe(false);
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 60_000);

	it("dispose() leaves a process running that inherits the dir and names the daemon's selector", async () => {
		const harness = await IsolatedDaemon.create();
		// As a `grep` for the daemon in a shell the test started: its environment names the dir, its arguments the
		// selector. The `:` keeps `sh` from replacing itself with `sleep`, so the cleanup stops its group, `sleep` too.
		const bystander = Bun.spawn(["sh", "-c", "sleep 60; :", DAEMON_WORKER_ARG], {
			env: { ...process.env },
			detached: true,
		});
		cleanups.push(() => {
			try {
				process.kill(-bystander.pid, "SIGKILL");
			} catch {
				// The group is gone.
			}
		});
		await Bun.sleep(100);

		const outcome = await outcomeOf(harness.dispose());

		expect(outcome).toBe("ok");
		await Bun.sleep(100);
		expect(bystander.signalCode).toBeNull();
		expect(exited(bystander.pid)).toBe(false);
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 60_000);

	it("track() holds a process when it is called, not when the teardown runs", async () => {
		const harness = await IsolatedDaemon.create();
		const unit = Bun.spawn(["sleep", "60"]);
		cleanups.push(() => unit.kill("SIGKILL"));
		const pinning = spyOn(Process, "fromPid");
		cleanups.push(() => pinning.mockRestore());

		harness.track(unit.pid);
		// A pid kept to be looked up at teardown could name another process by then.
		expect(pinning.mock.calls.map(([pid]) => pid)).toContain(unit.pid);
		const outcome = await outcomeOf(harness.dispose());

		expect(outcome).toBe("ok");
		await Promise.race([unit.exited, Bun.sleep(1_000)]);
		expect(unit.signalCode).toBe("SIGKILL");
	}, 60_000);

	it("dispose() ends within its time when removing the dir stalls, and says so", async () => {
		const harness = await IsolatedDaemon.create();
		const realRm = fsp.rm;
		let removal: Promise<void> | undefined;
		const slow = spyOn(fsp, "rm").mockImplementation((async (target: fs.PathLike, options?: fs.RmOptions) => {
			if (target !== harness.dir) return realRm(target, options);
			removal = Bun.sleep(5_000).then(() => realRm(target, options));
			return removal;
		}) as typeof fsp.rm);
		cleanups.push(async () => {
			slow.mockRestore();
			await removal;
			fs.rmSync(harness.dir, { recursive: true, force: true });
		});

		const started = Date.now();
		const outcome = await outcomeOf(harness.dispose());

		expect(Date.now() - started).toBeLessThan(HOOK_BUDGET_MS);
		expect(outcome).toContain(`removing ${harness.dir} had not finished`);
	}, 30_000);

	it("dispose() names a process it did not see exit", async () => {
		const harness = await IsolatedDaemon.create();
		const unit = Bun.spawn(["sleep", "60"]);
		cleanups.push(() => unit.kill("SIGKILL"));
		harness.track(unit.pid);
		const unseen = spyOn(Process.prototype, "waitForExit").mockImplementation(async () => false);
		cleanups.push(() => unseen.mockRestore());

		const outcome = await outcomeOf(harness.dispose());

		expect(outcome).toContain(`pid ${unit.pid} was not seen to exit`);
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 30_000);

	it("dispose() ends within its time when a native exit wait never returns, and names the pid", async () => {
		const harness = await IsolatedDaemon.create();
		const unit = Bun.spawn(["sleep", "60"]);
		cleanups.push(() => unit.kill("SIGKILL"));
		harness.track(unit.pid);
		// The native wait counts its limit from when its job starts, and its status checks can overrun it.
		const stuck = spyOn(Process.prototype, "waitForExit").mockImplementation(() => new Promise<boolean>(() => {}));
		cleanups.push(() => stuck.mockRestore());

		const started = performance.now();
		const outcome = await outcomeOf(harness.dispose());

		expect(performance.now() - started).toBeLessThan(HOOK_BUDGET_MS);
		expect(outcome).toContain(`pid ${unit.pid} was not seen to exit`);
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 30_000);

	it("dispose() starts no daemon in its dir once it began, also for a launch that reaches the spawner late", async () => {
		const harness = await IsolatedDaemon.create();
		const unit = Bun.spawn(["sleep", "60"]);
		cleanups.push(() => unit.kill("SIGKILL"));
		harness.track(unit.pid);
		const realWait = Process.prototype.waitForExit;
		let launch: Promise<string> | undefined;
		// While the teardown waits for what it killed, the env still names the dir: a client's launch lands there.
		const racing = spyOn(Process.prototype, "waitForExit").mockImplementation(async function (
			this: Process,
			options?: Parameters<Process["waitForExit"]>[0],
		) {
			launch ??= outcomeOf(daemonClient());
			await launch;
			return realWait.call(this, options);
		});
		cleanups.push(async () => {
			racing.mockRestore();
			await closeDaemonClient();
			for (const pid of daemonsIn(harness.dir)) process.kill(pid, "SIGKILL");
		});

		const outcome = await outcomeOf(harness.dispose());

		expect(launch).toBeDefined();
		expect(await launch).toContain("its IsolatedDaemon is being or was disposed of");
		expect(daemonsIn(harness.dir)).toEqual([]);
		expect(outcome).toBe("ok");
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 30_000);

	it("holds each daemon it starts from the start, also one that exits at once", async () => {
		// The spawner the fixture gives the client, to start a process that exits at once as one of its daemons.
		const seam = spyOn(clientModule, "setDaemonSpawnerForTests");
		cleanups.push(() => seam.mockRestore());
		const harness = await IsolatedDaemon.create();
		const spawner = seam.mock.calls.at(-1)?.[0];
		if (!spawner) throw new Error("create() installed no daemon spawner");
		const pids: number[] = [];
		for (let i = 0; i < 20; i++) {
			pids.push(
				spawner({
					application: "true",
					args: [],
					env: { PATH: process.env.PATH ?? "/usr/bin:/bin", [DAEMON_DIR_ENV]: harness.dir },
					cwd: harness.dir,
				}).pid,
			);
		}
		const realKill = Process.prototype.killTree;
		const killed: number[] = [];
		const killing = spyOn(Process.prototype, "killTree").mockImplementation(function (
			this: Process,
			signal?: number | null,
		) {
			killed.push(this.pid);
			return realKill.call(this, signal);
		});
		cleanups.push(() => killing.mockRestore());

		const outcome = await outcomeOf(harness.dispose());

		// A pid looked up after the spawn returned could have been reaped and given to another process by then.
		expect(outcome).toBe("ok");
		expect(killed.toSorted((a, b) => a - b)).toEqual(pids.toSorted((a, b) => a - b));
	}, 30_000);

	const envCases: Array<[string, { dir?: string; tcp?: string }]> = [
		["both unset", {}],
		["both set", { dir: path.join(os.tmpdir(), "omp-outer-dir-never-made"), tcp: "127.0.0.1:9" }],
		["only the TCP endpoint set", { tcp: "127.0.0.1:9" }],
	];
	for (const order of ["the first one first", "the second one first"] as const) {
		for (const [label, before] of envCases) {
			it(`two overlapping fixtures disposed with ${order} leave the env as it was before both (${label})`, async () => {
				const put = (name: string, value: string | undefined) => {
					if (value === undefined) delete process.env[name];
					else process.env[name] = value;
				};
				const env = () => ({ dir: process.env[DAEMON_DIR_ENV], tcp: process.env[DAEMON_TCP_ENV] });
				const saved = env();
				cleanups.push(() => {
					put(DAEMON_DIR_ENV, saved.dir);
					put(DAEMON_TCP_ENV, saved.tcp);
				});
				put(DAEMON_DIR_ENV, before.dir);
				put(DAEMON_TCP_ENV, before.tcp);
				const first = await IsolatedDaemon.create();
				const second = await IsolatedDaemon.create();
				expect(env()).toEqual({ dir: second.dir, tcp: undefined });

				const [early, late] = order === "the first one first" ? [first, second] : [second, first];
				const outcomes = [await outcomeOf(early.dispose()), await outcomeOf(late.dispose())];

				expect(outcomes).toEqual(["ok", "ok"]);
				// Both variables exactly: a dir removed by then, or a lost TCP endpoint, would send later clients elsewhere.
				expect(env()).toStrictEqual({ dir: before.dir, tcp: before.tcp });
				expect(fs.existsSync(first.dir) || fs.existsSync(second.dir)).toBe(false);
			}, 30_000);
		}
	}

	/**
	 * A fixture over an env that names a dir of its own, the fixture's spawner wrapped to record each launch's dir (and
	 * refuse one outside the fixture's dir, so no real daemon starts there), and the shared client paused in the
	 * fixture's dir at `pauseAt` until `release()`.
	 */
	async function clientPausedAt(pauseAt: "its token read" | "its launch claim") {
		const outer = fs.mkdtempSync(path.join(os.tmpdir(), "omp-outer-"));
		const saved = { dir: process.env[DAEMON_DIR_ENV], tcp: process.env[DAEMON_TCP_ENV] };
		let release = () => {};
		cleanups.push(async () => {
			release();
			await closeDaemonClient();
			if (saved.dir === undefined) delete process.env[DAEMON_DIR_ENV];
			else process.env[DAEMON_DIR_ENV] = saved.dir;
			if (saved.tcp === undefined) delete process.env[DAEMON_TCP_ENV];
			else process.env[DAEMON_TCP_ENV] = saved.tcp;
			fs.rmSync(outer, { recursive: true, force: true });
		});
		process.env[DAEMON_DIR_ENV] = outer;
		delete process.env[DAEMON_TCP_ENV];
		const seam = spyOn(clientModule, "setDaemonSpawnerForTests");
		const harness = await IsolatedDaemon.create();
		const fixtureSpawner = seam.mock.calls.at(-1)?.[0];
		seam.mockRestore();
		if (!fixtureSpawner) throw new Error("create() installed no daemon spawner");
		const launches: string[] = [];
		const recording: DaemonSpawner = options => {
			const dir = options.env[DAEMON_DIR_ENV] ?? "";
			launches.push(dir);
			if (dir !== harness.dir) throw new Error(`the test starts no daemon in ${dir}`);
			return fixtureSpawner(options);
		};
		clientModule.setDaemonSpawnerForTests(recording);
		cleanups.push(() => clientModule.setDaemonSpawnerForTests(fixtureSpawner));
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let reached = () => {};
		const paused = new Promise<void>(resolve => {
			reached = resolve;
		});
		let once = false;
		if (pauseAt === "its token read") {
			const tokenPath = path.join(harness.dir, "token");
			const realReadFile = fsp.readFile;
			const reading = spyOn(fsp, "readFile").mockImplementation((async (
				...args: Parameters<typeof fsp.readFile>
			) => {
				if (once || String(args[0]) !== tokenPath) return realReadFile(...args);
				once = true;
				reached();
				await gate;
				return realReadFile(...args);
			}) as typeof fsp.readFile);
			cleanups.push(() => reading.mockRestore());
		} else {
			// The client finds no daemon in the fixture's dir and takes the launch claim there.
			const realClaim = launchModule.claimDaemonLaunch;
			const claiming = spyOn(launchModule, "claimDaemonLaunch").mockImplementation(async (holdMs: number) => {
				const won = await realClaim(holdMs);
				if (once) return won;
				once = true;
				reached();
				await gate;
				return won;
			});
			cleanups.push(() => claiming.mockRestore());
		}
		const connecting = outcomeOf(daemonClient());
		await paused;
		return { outer, harness, launches, connecting, release };
	}

	it("a client that is starting a daemon when the teardown begins starts none, there or for the env it points to", async () => {
		const { outer, harness, launches, connecting, release } = await clientPausedAt("its launch claim");

		const outcome = await outcomeOf(harness.dispose());
		expect(process.env[DAEMON_DIR_ENV]).toBe(outer);
		release();

		// The teardown closes the client and points the env back; either one stops the launch.
		expect(await connecting).toMatch(/Daemon client closed|endpoint changed/);
		expect(launches).toEqual([]);
		expect(outcome).toBe("ok");
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 30_000);

	it("a client reading its token when the env is pointed back claims, writes and starts nothing for the env it points to", async () => {
		const { outer, harness, launches, connecting, release } = await clientPausedAt("its token read");

		// What a teardown does first; the client stays open.
		process.env[DAEMON_DIR_ENV] = outer;
		release();
		const failure = await connecting;
		const outcome = await outcomeOf(harness.dispose());

		expect(failure).toContain("endpoint changed");
		expect(launches).toEqual([]);
		expect(fs.readdirSync(outer)).toEqual([]);
		expect(outcome).toBe("ok");
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 30_000);

	it("closing the shared client while it is starting a daemon ends that start at once: it starts none", async () => {
		const { harness, launches, connecting, release } = await clientPausedAt("its launch claim");

		const closing = closeDaemonClient();
		release();
		await closing;
		const failure = await connecting;
		const outcome = await outcomeOf(harness.dispose());

		expect(failure).toContain("Daemon client closed");
		expect(launches).toEqual([]);
		expect(outcome).toBe("ok");
		expect(fs.existsSync(harness.dir)).toBe(false);
	}, 30_000);
});
