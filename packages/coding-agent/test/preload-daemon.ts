/**
 * Gives a test process its own omp daemon runtime dir (`OMP_DAEMON_DIR`), so no test reaches or leaves the shared
 * per-user daemon, and stops what started there once the process's tests have run.
 *
 * The preload runs once per `bun test` process, and once per file under `--isolate` and in a `--parallel` worker,
 * which start each file afresh: each run gets a fresh temp dir. A file that points `OMP_DAEMON_DIR` elsewhere (the
 * IsolatedDaemon fixture, a test's own dir) runs its daemons there and stops them itself.
 *
 * The dir holds a launch log from the start. A client that launches a daemon there appends the daemon's pid and its
 * start mark, the kernel's record of its start, right after the spawn (`noteLaunchedDaemon` in src/daemon/launch.ts),
 * whichever process of the run launched it: this one, or a CLI a test started with this environment. Unlike the
 * launch claim, which a daemon removes once it has started, no daemon removes the log. After the file's own hooks, a
 * hook registered here pins each logged process that has the logged start mark and runs the daemon's selector, asks
 * the dir's daemon to shut down, and kills each pinned daemon still running with its descendants. It reads the log
 * again after the shutdown, and on each probe of the dir's lock while a daemon holds it or a logged process could not
 * be checked, so it also kills a daemon that another process of the run launched meanwhile; its last read follows the
 * probe that found the lock free. Then it removes the dir. Each of its asynchronous waits races one deadline. It
 * signals no process it did not pin that way, and it reports a daemon that no line names and that stays.
 *
 * Two limits remain. The launcher pins the daemon by the pid the spawn returned, so a process that took that pid in
 * between, after the daemon exited, would be logged in its place; it would also have to run the daemon's selector to
 * be killed. And a launcher in another process that is held up between its spawn and its append can append after the
 * teardown's last read: that daemon is left running, nothing is killed in its place. A signal goes through the pin:
 * on Linux its pidfd; on macOS the native code checks the start again right before it signals by pid, which leaves a
 * short gap (crates/shell/src/proctree.rs).
 *
 * The dir is set in `process.env`, which reaches a child only through an environment built from it: `Bun.spawn`
 * without `env`, and a terminal's child (`PtySession`), get the environment the process started with, which lacks
 * the dir, so a CLI started that way uses the per-user dir under its HOME. Such a test passes the dir itself
 * (test/restart-supervisor.test.ts, `runBun` in test/helpers/Ucodingagen30.ts).
 *
 * A run that ends before that hook, as by `process.exit` in a test, removes the dir as it exits if nothing is in it
 * but the empty log. A run that a signal kills, or that `bun test --watch` starts again before its hooks ran, leaves
 * the dir, and a daemon there runs until it stops by itself.
 *
 * The daemon modules and the native addon are imported only once the dir is used, not statically: the test processes
 * of every package load this preload, once per file under `--isolate`, and most never start a daemon.
 */
import { afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as Natives from "@oh-my-pi/pi-natives";
import type { Process } from "@oh-my-pi/pi-natives";
import { DAEMON_DIR_ENV, DAEMON_WORKER_ARG } from "../src/daemon/protocol";

/** The launch log's name in the dir (`daemonLaunchLogPath` in src/daemon/paths.ts). */
const LAUNCH_LOG = "launched.jsonl";
/**
 * Set beside `OMP_DAEMON_DIR` to the same dir: a `bun test` that a test starts with this process's environment gets
 * both, and its preload then knows the dir is a parent test run's, not its caller's session state (`OMP_TEST_*` is
 * kept for a test process, scripts/test-env.ts).
 */
const PRELOAD_MARK_ENV = "OMP_TEST_PRELOAD_DAEMON_DIR";
/** The most the teardown takes in all, counted from the hook's start, and the hook's timeout above it. */
const TEARDOWN_TIMEOUT_MS = 8_000;
const TEARDOWN_HOOK_MS = 10_000;
/** The parts of that time for the shared connection, the probe and the shutdown request. */
const CLIENT_WAIT_MS = 1_000;
const PROBE_TIMEOUT_MS = 1_000;
const SHUTDOWN_TIMEOUT_MS = 1_000;
/** Kept at the end of that time: to kill what is left and see it exit, then to remove the dir. */
const KILL_RESERVE_MS = 2_000;
const REMOVE_RESERVE_MS = 500;
/** How often the teardown looks at the dir's lock and its log while a daemon holds the lock. */
const LOCK_POLL_MS = 25;

const TIMED_OUT = Symbol("timed out");

/** Milliseconds on the monotonic clock, which a step of the wall clock does not move. */
function now(): number {
	return performance.now();
}

/** `promise`'s outcome, or {@link TIMED_OUT} when `ms` pass first. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<typeof TIMED_OUT>(resolve => {
		timer = setTimeout(resolve, Math.max(0, ms), TIMED_OUT);
	});
	try {
		return await Promise.race([promise, expired]);
	} finally {
		clearTimeout(timer);
	}
}

function setDaemonDir(dir: string | undefined): void {
	for (const env of [process.env, Bun.env]) {
		if (dir === undefined) delete env[DAEMON_DIR_ENV];
		else env[DAEMON_DIR_ENV] = dir;
	}
}

function isEnoent(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

interface Launch {
	pid: number;
	startMark: string;
}

/**
 * The launches the dir's log names, each once, and why the log could not be read when it could not. A log that is
 * gone names none; so does a line being written, or a damaged one.
 */
function readLaunchLog(dir: string): { launches: Launch[]; error?: string } {
	let text: string;
	try {
		text = fs.readFileSync(path.join(dir, LAUNCH_LOG), "utf8");
	} catch (error) {
		return { launches: [], error: isEnoent(error) ? undefined : String(error) };
	}
	const launches = new Map<string, Launch>();
	for (const line of text.split("\n")) {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof value !== "object" || value === null || !("pid" in value) || !("startMark" in value)) continue;
		const { pid, startMark } = value;
		if (typeof pid === "number" && typeof startMark === "string") {
			launches.set(`${pid} ${startMark}`, { pid, startMark });
		}
	}
	return { launches: [...launches.values()] };
}

/** Whether anything was written in the dir: a file beside the log, or a line in it. False once a test removed it. */
function dirUsed(dir: string): boolean {
	try {
		const names = fs.readdirSync(dir);
		if (names.some(name => name !== LAUNCH_LOG)) return true;
		return names.length > 0 && fs.statSync(path.join(dir, LAUNCH_LOG)).size > 0;
	} catch {
		return false;
	}
}

/** Whether some process has `pid`: one this process may not signal has it too. */
function pidTaken(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/**
 * Pins the process `launch` names if it is still the launched daemon: it has the logged start mark, which the native
 * addon reads as it pins the process, and its arguments name the daemon's selector. Both are read by pid, so the
 * pinned process must still run after them: it then held the pid throughout, and what was read is its own. `"other"`
 * when the launched daemon is positively gone: no process has the pid, another mark or other arguments hold it, or
 * it exited. `"unknown"` when that could not be told (no pin for a pid some process has, no mark, no arguments read).
 */
function pinLaunched(processes: typeof Process, launch: Launch): Process | "other" | "unknown" {
	const pinned = processes.fromPid(launch.pid);
	if (!pinned) return pidTaken(launch.pid) ? "unknown" : "other";
	const startMark = pinned.startMark;
	if (startMark === null) return "unknown";
	if (startMark !== launch.startMark) return "other";
	const args = pinned.args();
	if (pinned.status() !== "running") return "other";
	if (args.length === 0) return "unknown";
	return args.includes(DAEMON_WORKER_ARG) ? pinned : "other";
}

/**
 * Pins the launched daemons, asks the dir's daemon to shut down, kills each pinned daemon still running, and removes
 * the dir, within {@link TEARDOWN_TIMEOUT_MS} of `start` on the {@link now} clock: each asynchronous wait races the
 * time left. The synchronous steps (reading the dir and its log, the pins, the kills, the lock probes) are not raced.
 * Every step runs whether or not an earlier one failed; then this throws naming what it could not finish and the time
 * it took.
 */
async function stopDaemons(dir: string, start: number): Promise<void> {
	const deadline = start + TEARDOWN_TIMEOUT_MS;
	const gracefulEnd = deadline - KILL_RESERVE_MS;
	const killEnd = deadline - REMOVE_RESERVE_MS;
	const left = (end: number, cap = Number.POSITIVE_INFINITY) => Math.max(0, Math.min(cap, end - now()));
	const unfinished: string[] = [];
	if (dirUsed(dir)) {
		// The client, the probe and the lock follow the env, which a file can leave naming another dir.
		const previousDir = process.env[DAEMON_DIR_ENV];
		setDaemonDir(dir);
		try {
			let natives: typeof Natives | undefined;
			try {
				const loaded = await within(import("@oh-my-pi/pi-natives"), left(gracefulEnd));
				if (loaded === TIMED_OUT) unfinished.push("the native addon had not loaded in time");
				else natives = loaded;
			} catch (error) {
				unfinished.push(`the native addon failed to load: ${error}`);
			}
			const processes = natives?.Process;
			const pinned: Process[] = [];
			// A logged launch is settled once it is pinned or shown to be gone; one that could not be told is looked
			// at again on each read, and named at the end if it never settles.
			const settled = new Set<string>();
			const unsettled = new Map<string, string>();
			let logError: string | undefined;
			const pinNew = (): Process[] => {
				const fresh: Process[] = [];
				const { launches, error } = readLaunchLog(dir);
				logError ??= error;
				if (!processes) return fresh;
				for (const launch of launches) {
					const key = `${launch.pid} ${launch.startMark}`;
					if (settled.has(key)) continue;
					let launched: ReturnType<typeof pinLaunched>;
					try {
						launched = pinLaunched(processes, launch);
					} catch (error) {
						unsettled.set(key, `pid ${launch.pid} could not be checked: ${error}`);
						continue;
					}
					if (launched === "unknown") {
						unsettled.set(key, `pid ${launch.pid} could not be checked`);
						continue;
					}
					settled.add(key);
					unsettled.delete(key);
					if (launched !== "other") fresh.push(launched);
				}
				pinned.push(...fresh);
				return fresh;
			};
			const kill = (targets: Process[]) => {
				for (const p of targets) {
					try {
						p.killTree();
					} catch (error) {
						unfinished.push(`killing pid ${p.pid} failed: ${error}`);
					}
				}
			};
			// A native wait settles in the addon's pool, which can be busy past its own timeout: each is raced.
			const waitExits = (targets: Process[], end: number) =>
				Promise.all(
					targets.map(async p => {
						try {
							return (await within(p.waitForExit({ timeoutMs: left(end) }), left(end))) === true;
						} catch {
							return false;
						}
					}),
				);
			const killAndWait = async (targets: Process[]) => {
				kill(targets);
				const exited = await waitExits(targets, killEnd);
				targets.forEach((p, i) => {
					if (!exited[i]) unfinished.push(`pid ${p.pid} was not seen to exit`);
				});
			};

			// Pinned before the shutdown, so the waits below see a daemon exit on it.
			pinNew();
			let stopping = false;
			try {
				const client = await within(import("../src/daemon/client"), left(gracefulEnd));
				if (client !== TIMED_OUT) {
					await within(client.closeDaemonClient(), left(gracefulEnd, CLIENT_WAIT_MS));
					const probing = client.probeDaemon();
					const probe = await within(probing, left(gracefulEnd, PROBE_TIMEOUT_MS));
					if (probe === TIMED_OUT) {
						// Close a connection the probe makes after this gave up on it.
						probing.then(
							late => late?.close(),
							() => {},
						);
					} else if (probe) {
						let answer: unknown;
						try {
							answer = await within(probe.request({ op: "shutdown" }), left(gracefulEnd, SHUTDOWN_TIMEOUT_MS));
						} catch {
							// A daemon that took the request can close the connection before it answers.
						} finally {
							probe.close();
						}
						// One that did not answer in time may never exit on its own: kill it at once.
						stopping = answer !== TIMED_OUT;
					}
				}
			} catch {
				// The kill below.
			}
			// A launch logged meanwhile, by another process of the run.
			pinNew();
			if (stopping) await waitExits(pinned, gracefulEnd);
			await killAndWait([...pinned]);
			// While a daemon holds the dir's lock, or a launch is not settled, the log can still gain or settle the
			// line that names it: each newly pinned daemon is killed. The log is read after each lock probe, so the
			// last read follows the probe that found the lock free. A daemon that no line names and that stays is
			// reported, never killed by a guess.
			try {
				const paths = await within(import("../src/daemon/paths"), left(killEnd));
				const FileLock = natives?.FileLock;
				if (!FileLock || paths === TIMED_OUT) {
					unfinished.push("its daemon lock could not be read in time");
				} else {
					const lock = paths.daemonLockPath();
					for (;;) {
						const held = FileLock.isHeld(lock);
						const fresh = pinNew();
						if (fresh.length > 0) await killAndWait(fresh);
						else if (!held && unsettled.size === 0) break;
						if (left(killEnd) <= 0) break;
						await Bun.sleep(Math.min(LOCK_POLL_MS, left(killEnd)));
					}
					if (FileLock.isHeld(lock)) unfinished.push("a daemon no launch log line names still runs there");
				}
			} catch (error) {
				unfinished.push(`its daemon lock could not be read: ${error}`);
			}
			unfinished.push(...unsettled.values());
			if (logError !== undefined) unfinished.push(`its launch log could not be read: ${logError}`);
		} finally {
			setDaemonDir(previousDir);
		}
	}
	try {
		if ((await within(fs.promises.rm(dir, { recursive: true, force: true }), left(deadline))) === TIMED_OUT) {
			unfinished.push(`removing it had not finished ${TEARDOWN_TIMEOUT_MS} ms after the teardown began`);
		}
	} catch (error) {
		unfinished.push(`removing it failed: ${error}`);
	}
	if (unfinished.length > 0) {
		const took = Math.round(now() - start);
		throw new Error(
			`The test process's daemon dir ${dir} was not cleaned up after ${took} ms: ${unfinished.join("; ")}`,
		);
	}
}

/**
 * Drops an `OMP_DAEMON_DIR` that a parent test run's preload set (its mark names the same dir), before the preload
 * checks for variables a caller left: the run gets a dir of its own instead of refusing or starting again. A value
 * without that mark is the caller's, and the preload clears it as any other.
 */
export function forgetInheritedDaemonDir(): void {
	const inherited = process.env[DAEMON_DIR_ENV];
	const mark = process.env[PRELOAD_MARK_ENV];
	for (const env of [process.env, Bun.env]) {
		delete env[PRELOAD_MARK_ENV];
		if (inherited !== undefined && inherited === mark) delete env[DAEMON_DIR_ENV];
	}
}

/** Points `OMP_DAEMON_DIR` at a fresh temp dir with an empty launch log, stopped as the module comment says. */
export function isolateDaemonDir(): void {
	// Short base: the daemon's endpoint is a Unix socket under this dir. The prefix names this preload alone.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tdmn-"));
	const log = path.join(dir, LAUNCH_LOG);
	// A launcher appends to the log only where it exists: it creates none.
	fs.writeFileSync(log, "", { mode: 0o600 });
	setDaemonDir(dir);
	for (const env of [process.env, Bun.env]) env[PRELOAD_MARK_ENV] = dir;
	const removeIfUnused = () => {
		try {
			if (dirUsed(dir)) return;
			fs.rmSync(log, { force: true });
			fs.rmdirSync(dir);
		} catch {
			// Removed already, or something was written in it meanwhile.
		}
	};
	process.once("exit", removeIfUnused);
	afterAll(async () => {
		const start = now();
		process.off("exit", removeIfUnused);
		await stopDaemons(dir, start);
	}, TEARDOWN_HOOK_MS);
}
