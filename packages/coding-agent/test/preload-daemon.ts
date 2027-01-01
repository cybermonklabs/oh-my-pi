/**
 * Gives a test process its own omp daemon runtime dir (`OMP_DAEMON_DIR`), so no test reaches or leaves the shared
 * per-user daemon, and stops what started there once the process's tests have run.
 *
 * The preload runs once per `bun test` process, and once per file under `--isolate` and in a `--parallel` worker,
 * which start each file afresh: each run gets a fresh temp dir. A file that points `OMP_DAEMON_DIR` elsewhere (the
 * IsolatedDaemon fixture, a test's own dir) runs its daemons there and stops them itself.
 *
 * A daemon is held from its launch. The client that starts one names it in the dir's launch claim, with the start
 * time it read right after the spawn (`src/daemon/launch.ts`), and a watcher on the dir pins that process then,
 * whichever process of the run launched it: this one, or a CLI a test started with this environment. After the
 * file's own hooks, a hook registered here asks the dir's daemon to shut down, kills each held daemon still running
 * with its descendants, and removes the dir. It kills no process it did not pin that way; a daemon it could not hold
 * and that stays is reported instead.
 *
 * The dir is set in `process.env`, which reaches a child only through an environment built from it: `Bun.spawn`
 * without `env`, and a terminal's child (`PtySession`), get the environment the process started with, which lacks
 * the dir, so a CLI started that way uses the per-user dir under its HOME. Such a test passes the dir itself
 * (test/restart-supervisor.test.ts, `runBun` in test/helpers/Ucodingagen30.ts).
 *
 * A run that ends before that hook, as by `process.exit` in a test, removes the dir as it exits if nothing is left in
 * it. A run that a signal kills, or that `bun test --watch` starts again before its hooks ran, leaves the dir, and a
 * daemon there runs until it stops by itself.
 *
 * The daemon modules and the native addon are imported only once the dir is used, not statically: the test processes
 * of every package load this preload, once per file under `--isolate`, and most never start a daemon.
 */
import { afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Process } from "@oh-my-pi/pi-natives";
import { DAEMON_DIR_ENV } from "../src/daemon/protocol";

/** The launch claim's name in the dir (`daemonLaunchClaimPath` in src/daemon/paths.ts). */
const LAUNCH_CLAIM = "launch.claim";
/**
 * Set beside `OMP_DAEMON_DIR` to the same dir: a `bun test` that a test starts with this process's environment gets
 * both, and its preload then knows the dir is a parent test run's, not its caller's session state (`OMP_TEST_*` is
 * kept for a test process, scripts/test-env.ts).
 */
const PRELOAD_MARK_ENV = "OMP_TEST_PRELOAD_DAEMON_DIR";
/** The most the teardown awaits in all, and the hook's timeout above it. */
const TEARDOWN_TIMEOUT_MS = 8_000;
const TEARDOWN_HOOK_MS = 10_000;
/** The parts of that time for the shared connection, the probe and the shutdown request. */
const CLIENT_WAIT_MS = 1_000;
const PROBE_TIMEOUT_MS = 1_000;
const SHUTDOWN_TIMEOUT_MS = 1_000;
/** Kept at the end of that time: to kill what is left and see it exit, then to remove the dir. */
const KILL_RESERVE_MS = 2_000;
const REMOVE_RESERVE_MS = 500;

const TIMED_OUT = Symbol("timed out");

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

/**
 * Pins the daemon the dir's launch claim names, if it is the process its launcher started: the same pid with the
 * start time the launcher read. Before the launch the claim holds the claiming client's pid alone, which names no
 * daemon.
 */
async function holdClaimedDaemon(dir: string, held: Map<number, Process>): Promise<void> {
	let claim: unknown;
	try {
		claim = JSON.parse(fs.readFileSync(path.join(dir, LAUNCH_CLAIM), "utf8"));
	} catch {
		return;
	}
	if (typeof claim !== "object" || claim === null || !("pid" in claim) || !("startedAt" in claim)) return;
	const { pid, startedAt } = claim;
	if (typeof pid !== "number" || typeof startedAt !== "number" || held.has(pid)) return;
	const [{ Process }, { isSameProcess }] = await Promise.all([
		import("@oh-my-pi/pi-natives"),
		import("../src/daemon/children"),
	]);
	const pinned = Process.fromPid(pid);
	// Checked after the pin: a process that took the pid meanwhile has another start time.
	if (pinned && isSameProcess(pid, startedAt)) held.set(pid, pinned);
}

/**
 * Asks the dir's daemon to shut down, kills each held daemon still running, and removes the dir. Every step runs
 * whether or not an earlier one failed; then this throws naming what it could not finish.
 */
async function stopDaemons(dir: string, held: Map<number, Process>): Promise<void> {
	const deadline = Date.now() + TEARDOWN_TIMEOUT_MS;
	const gracefulEnd = deadline - KILL_RESERVE_MS;
	const killEnd = deadline - REMOVE_RESERVE_MS;
	const left = (end: number, cap = Number.POSITIVE_INFINITY) => Math.max(0, Math.min(cap, end - Date.now()));
	const unfinished: string[] = [];
	let used = held.size > 0;
	try {
		used ||= fs.readdirSync(dir).length > 0;
	} catch {
		// A test removed it.
	}
	if (used) {
		// The client, the probe and the lock follow the env, which a file can leave naming another dir.
		const previousDir = process.env[DAEMON_DIR_ENV];
		setDaemonDir(dir);
		try {
			let stopping = false;
			try {
				const { closeDaemonClient, probeDaemon } = await import("../src/daemon/client");
				await within(closeDaemonClient(), left(gracefulEnd, CLIENT_WAIT_MS));
				const probing = probeDaemon();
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
			} catch {
				// The kill below.
			}
			const pinned = [...held.values()];
			if (stopping) {
				await Promise.all(pinned.map(p => p.waitForExit({ timeoutMs: left(gracefulEnd) }).catch(() => false)));
			}
			for (const p of pinned) {
				try {
					p.killTree();
				} catch (error) {
					unfinished.push(`killing pid ${p.pid} failed: ${error}`);
				}
			}
			const exited = await Promise.all(
				pinned.map(p => p.waitForExit({ timeoutMs: left(killEnd) }).catch(() => false)),
			);
			pinned.forEach((p, i) => {
				if (!exited[i]) unfinished.push(`pid ${p.pid} was not seen to exit`);
			});
			// A daemon no claim named (it started and removed the claim before the watcher read it): one that took
			// the shutdown is let go, and one still here is reported, never killed by a guess.
			try {
				const [{ FileLock }, { daemonLockPath }] = await Promise.all([
					import("@oh-my-pi/pi-natives"),
					import("../src/daemon/paths"),
				]);
				const lock = daemonLockPath();
				while (FileLock.isHeld(lock) && left(killEnd) > 0) await Bun.sleep(25);
				if (FileLock.isHeld(lock)) unfinished.push("a daemon no launch claim named still runs there");
			} catch (error) {
				unfinished.push(`its daemon lock could not be read: ${error}`);
			}
		} finally {
			setDaemonDir(previousDir);
		}
	}
	try {
		if ((await within(fs.promises.rm(dir, { recursive: true, force: true }), left(deadline))) === TIMED_OUT) {
			unfinished.push(`removing it had not finished after ${TEARDOWN_TIMEOUT_MS} ms`);
		}
	} catch (error) {
		unfinished.push(`removing it failed: ${error}`);
	}
	if (unfinished.length > 0) {
		throw new Error(`The test process's daemon dir ${dir} was not cleaned up: ${unfinished.join("; ")}`);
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

/** Points `OMP_DAEMON_DIR` at a fresh temp dir, held and stopped as the module comment says. */
export function isolateDaemonDir(): void {
	// Short base: the daemon's endpoint is a Unix socket under this dir. The prefix names this preload alone.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tdmn-"));
	setDaemonDir(dir);
	for (const env of [process.env, Bun.env]) env[PRELOAD_MARK_ENV] = dir;
	const held = new Map<number, Process>();
	const holding: Promise<void>[] = [];
	const watcher = fs.watch(dir, () => {
		holding.push(holdClaimedDaemon(dir, held).catch(() => {}));
	});
	// A test that removes the dir ends the watch; teardown still runs.
	watcher.on("error", () => {});
	watcher.unref();
	const removeIfEmpty = () => {
		try {
			fs.rmdirSync(dir);
		} catch {
			// Removed already, or a daemon's files are left in it.
		}
	};
	process.once("exit", removeIfEmpty);
	afterAll(async () => {
		process.off("exit", removeIfEmpty);
		watcher.close();
		await holdClaimedDaemon(dir, held).catch(() => {});
		await Promise.all(holding);
		await stopDaemons(dir, held);
	}, TEARDOWN_HOOK_MS);
}
