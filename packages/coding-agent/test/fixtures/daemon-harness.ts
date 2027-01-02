/**
 * Runs a real omp daemon in a private runtime dir for one test.
 *
 * `OMP_DAEMON_DIR` is the only seam the client and server share, so it is set
 * (and `OMP_DAEMON_TCP` cleared) for the duration of one test and restored by
 * `dispose()`, which also shuts the daemon down, kills the processes the
 * fixture holds, and removes the dir.
 *
 * The fixture starts each daemon that this process starts in its dir itself
 * (`setDaemonSpawnerForTests`), with the client's own double fork, and holds
 * it by a process reference pinned before anything could reap it
 * (`spawnBreakawayProcess`). Teardown kills only what it holds that way and
 * what a test handed to `track()`: never a process found by its pid, command
 * line or environment, nor the pid a daemon's welcome names. A daemon another
 * process started in the dir (a CLI a test runs) is asked to shut down, but
 * not killed. From the start of `dispose()` on, this process starts no daemon
 * in the dir at all: the client's launch there fails.
 *
 * Each awaited step of either end takes at most what is left of its budget
 * ({@link CREATE_TIMEOUT_MS}, {@link TEARDOWN_TIMEOUT_MS}; a hook gets 5 s by
 * default), counted on one monotonic clock. System calls that run
 * synchronously, such as the signals of a kill, are outside it; work a step
 * started goes on after the step gave up on it, and what it leaves is cleaned
 * up when it ends (a dir made after `create()` gave up is removed then).
 * `dispose()` runs each cleanup step whether or not an earlier one failed,
 * then rejects naming what it could not finish: a process it did not see
 * exit, a dir removal still running.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, Process, type SpawnRawOptions, spawnBreakaway, spawnBreakawayProcess } from "@oh-my-pi/pi-natives";
import { closeDaemonClient, daemonClient, probeDaemon, setDaemonSpawnerForTests } from "../../src/daemon/client";
import { daemonLockPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV } from "../../src/daemon/protocol";

/** The most `create()` takes by default, and the part of it for a shared connection still being made. */
const CREATE_TIMEOUT_MS = 4_000;
const CLIENT_WAIT_MS = 3_000;
/** The most `dispose()` awaits in all. */
const TEARDOWN_TIMEOUT_MS = 4_000;
/** The parts of that time for the shared connection, the probe and the shutdown request. */
const TEARDOWN_CLIENT_WAIT_MS = 750;
const PROBE_TIMEOUT_MS = 750;
const SHUTDOWN_TIMEOUT_MS = 750;
/** Kept at the end of that time: to kill what is left and see it exit, then to remove the dir. */
const KILL_RESERVE_MS = 1_000;
const REMOVE_RESERVE_MS = 250;

const TIMED_OUT = Symbol("timed out");
const ABORTED = Symbol("aborted");

/** `promise`'s outcome, or {@link TIMED_OUT} when `ms` pass first, or {@link ABORTED} when `signal` fires first. */
async function within<T>(
	promise: Promise<T>,
	ms: number,
	signal?: AbortSignal,
): Promise<T | typeof TIMED_OUT | typeof ABORTED> {
	if (signal?.aborted) return ABORTED;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const expired = new Promise<typeof TIMED_OUT>(resolve => {
		timer = setTimeout(resolve, Math.max(0, ms), TIMED_OUT);
	});
	const aborted = new Promise<typeof ABORTED>(resolve => {
		onAbort = () => resolve(ABORTED);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([promise, expired, aborted]);
	} finally {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

/** Poll `probe` until it returns a truthy value; throws naming `what` after `timeoutMs`. */
export async function waitFor<T>(
	probe: () => T | undefined | null | false | Promise<T | undefined | null | false>,
	what: string,
	timeoutMs = 20_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
		await Bun.sleep(25);
	}
}

/** Whether `pid` names a live (or not yet reaped) process. */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Sets `name` in the env to `value`, or removes it for `undefined`. */
function putEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

/** Whether a daemon currently holds this runtime dir's single-instance lock. */
export function daemonLockHeld(): boolean {
	return FileLock.isHeld(daemonLockPath());
}

export interface IsolatedDaemonOptions {
	/** Gives up the setup: `create()` throws at once, the env stays as it was, and a dir made later is removed. */
	signal?: AbortSignal;
	/** The most `create()` takes (default {@link CREATE_TIMEOUT_MS}); a dir made after it is removed as well. */
	timeoutMs?: number;
}

/** The time on a clock that no change of the system's wall clock moves, in ms. */
const now = (): number => performance.now();

export class IsolatedDaemon {
	/** The fixtures set up in this process, by dir: {@link IsolatedDaemon.#spawn} starts their daemons. */
	static readonly #live = new Map<string, IsolatedDaemon>();
	/** The dirs whose fixture's teardown has begun: no daemon starts there any more. */
	static readonly #closing = new Set<string>();
	/** The fixtures that set the env and have not pointed it back yet, in the order they set it. */
	static readonly #envHolders: IsolatedDaemon[] = [];

	readonly dir: string;
	/** The env before this fixture set it; {@link IsolatedDaemon.#restoreEnv} of the fixture it names can change it. */
	#previousDir: string | undefined;
	#previousTcp: string | undefined;
	/** The daemons this fixture started, pinned at their spawn. */
	readonly #launched: Process[] = [];
	/** The processes a test handed to {@link track}, pinned when it did. */
	readonly #tracked: Process[] = [];

	private constructor(dir: string, previousDir: string | undefined, previousTcp: string | undefined) {
		this.dir = dir;
		this.#previousDir = previousDir;
		this.#previousTcp = previousTcp;
	}

	/**
	 * Makes the dir and points the env at it. A shared connection still being made dials whatever dir the env names
	 * at each attempt, and could start its daemon in this one, so it is waited for first, for at most
	 * {@link CLIENT_WAIT_MS}. When the budget ends or `signal` fires first, this throws at once with the env as it was;
	 * a dir still being made then is removed once it is made, as nobody will dispose of it. A signal that fired before
	 * the call touches nothing, not even the shared connection.
	 */
	static async create(options: IsolatedDaemonOptions = {}): Promise<IsolatedDaemon> {
		const { signal } = options;
		const timeoutMs = options.timeoutMs ?? CREATE_TIMEOUT_MS;
		const deadline = now() + timeoutMs;
		const left = () => Math.max(0, deadline - now());
		const givenUp = () =>
			signal?.aborted ? "its signal fired" : now() >= deadline ? `${timeoutMs} ms passed` : undefined;
		// A signal that fired already touches nothing: not even the shared connection is closed.
		if (signal?.aborted) throw new Error("No isolated daemon was set up: its signal fired");
		const waited = await within(closeDaemonClient(), Math.min(CLIENT_WAIT_MS, left()), signal);
		if (waited === TIMED_OUT && now() < deadline) {
			throw new Error(
				`A shared daemon connection was still being made after ${CLIENT_WAIT_MS} ms; no isolated daemon was set up`,
			);
		}
		const early = givenUp();
		if (early) throw new Error(`No isolated daemon was set up: ${early}`);
		// Short base: the endpoint is a Unix socket under this dir.
		const making = fs.mkdtemp(path.join(os.tmpdir(), "omp-dmn-"));
		const made = await within(making, left(), signal);
		const late = givenUp();
		if (made === TIMED_OUT || made === ABORTED || late) {
			// The caller gave up (its hook timed out) while the dir was made: nobody will dispose of it.
			making
				.then(dir => fs.rm(dir, { recursive: true, force: true }))
				.catch(() => {
					// Not made, or already gone.
				});
			throw new Error(
				`No isolated daemon was set up: ${late ?? `${timeoutMs} ms passed`} while its dir was made, which is removed`,
			);
		}
		const dir = made;
		const previousDir = process.env[DAEMON_DIR_ENV];
		const previousTcp = process.env[DAEMON_TCP_ENV];
		process.env[DAEMON_DIR_ENV] = dir;
		delete process.env[DAEMON_TCP_ENV];
		const fixture = new IsolatedDaemon(dir, previousDir, previousTcp);
		IsolatedDaemon.#envHolders.push(fixture);
		// A new dir can bear the name of one removed before.
		IsolatedDaemon.#closing.delete(dir);
		IsolatedDaemon.#live.set(dir, fixture);
		setDaemonSpawnerForTests(IsolatedDaemon.#spawn);
		return fixture;
	}

	/** An isolated running daemon for clients that can probe but must not auto-start it. */
	static async running(options?: IsolatedDaemonOptions): Promise<IsolatedDaemon> {
		const harness = await IsolatedDaemon.create(options);
		try {
			await daemonClient();
			return harness;
		} catch (error) {
			try {
				await harness.dispose();
			} catch (teardown) {
				throw new AggregateError([error, teardown], "The isolated daemon did not start, and its teardown failed");
			}
			throw error;
		}
	}

	/**
	 * How the client starts a daemon once a fixture was set up in this process: one for a fixture's dir is held by that
	 * fixture, none starts for a dir whose teardown has begun, and any other starts as the client starts it. It stays
	 * installed: a client's launch can reach it after a teardown it raced.
	 */
	static #spawn(options: SpawnRawOptions): number {
		const dir = options.env[DAEMON_DIR_ENV] ?? "";
		if (IsolatedDaemon.#closing.has(dir)) {
			throw new Error(`No omp daemon starts in ${dir}: its IsolatedDaemon is being or was disposed of`);
		}
		const fixture = IsolatedDaemon.#live.get(dir);
		return fixture ? fixture.#launch(options) : spawnBreakaway(options);
	}

	#launch(options: SpawnRawOptions): number {
		// The double fork leaves the daemon outside this process's tree, as the client starts it. The process comes
		// back pinned before anything could reap it, so the reference names this daemon even if it exited at once.
		const pinned = spawnBreakawayProcess(options);
		this.#launched.push(pinned);
		return pinned.pid;
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.dispose();
	}

	/**
	 * Processes to kill on teardown if they are still alive (units), each held from this call on: a pid kept to be
	 * looked up later could name another process by then.
	 */
	track(...pids: number[]): void {
		for (const pid of pids) {
			if (pid === process.pid) continue;
			const pinned = Process.fromPid(pid);
			if (pinned) this.#tracked.push(pinned);
		}
	}

	/**
	 * Asks the daemon of the dir to shut down, kills each process the fixture holds with its descendants, points the
	 * env back, and removes the dir. No daemon starts in the dir from this call on. Every step runs whether or not an
	 * earlier one failed, and each awaits at most what is left of {@link TEARDOWN_TIMEOUT_MS}; then this rejects naming
	 * what it could not finish.
	 */
	async dispose(): Promise<void> {
		// The env can name the dir until the end, and a client's launch there can still be on its way: from here on it
		// fails, so every daemon of the dir that this process started is one the fixture holds.
		IsolatedDaemon.#closing.add(this.dir);
		IsolatedDaemon.#live.delete(this.dir);
		const deadline = now() + TEARDOWN_TIMEOUT_MS;
		const gracefulEnd = deadline - KILL_RESERVE_MS;
		const killEnd = deadline - REMOVE_RESERVE_MS;
		const left = (end: number, cap = Number.POSITIVE_INFINITY) => Math.max(0, Math.min(cap, end - now()));
		const ours = () => process.env[DAEMON_DIR_ENV] === this.dir;
		const unfinished: string[] = [];
		/**
		 * Waits for each process to exit until `end`, and returns whether it was seen to. The native wait counts its
		 * limit from when its job starts and can overrun it, so the whole wait is also raced against `end`.
		 */
		const waitExits = async (processes: Process[], end: number): Promise<boolean[]> => {
			const seen = processes.map(() => false);
			await within(
				Promise.all(
					processes.map((pinned, i) =>
						pinned.waitForExit({ timeoutMs: left(end) }).then(
							exited => {
								seen[i] = exited;
							},
							() => {},
						),
					),
				),
				left(end),
			);
			return seen;
		};

		// Let the daemon stop its units itself. A step that fails or runs out of time leaves that to the kill below.
		try {
			await within(closeDaemonClient(), left(gracefulEnd, TEARDOWN_CLIENT_WAIT_MS));
		} catch {
			// The kill below.
		}
		let stopping = false;
		// The probe follows the env: while it names another dir, it would reach another test's daemon or the user's.
		if (ours()) {
			const probing = probeDaemon();
			try {
				const probe = await within(probing, left(gracefulEnd, PROBE_TIMEOUT_MS));
				if (probe === TIMED_OUT) {
					// Close a connection the probe makes after this gave up on it.
					probing.then(
						late => late?.close(),
						() => {},
					);
				} else if (probe && probe !== ABORTED) {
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
		}
		if (stopping) await waitExits(this.#launched, gracefulEnd);

		// Kill what is left.
		const held = [...this.#launched.splice(0), ...this.#tracked.splice(0)];
		for (const pinned of held) {
			try {
				pinned.killTree();
			} catch (error) {
				unfinished.push(`killing pid ${pinned.pid} failed: ${error}`);
			}
		}
		const exited = await waitExits(held, killEnd);
		held.forEach((pinned, i) => {
			if (!exited[i]) unfinished.push(`pid ${pinned.pid} was not seen to exit`);
		});

		this.#restoreEnv();
		try {
			if ((await within(fs.rm(this.dir, { recursive: true, force: true }), left(deadline))) === TIMED_OUT) {
				unfinished.push(`removing ${this.dir} had not finished after ${TEARDOWN_TIMEOUT_MS} ms`);
			}
		} catch (error) {
			unfinished.push(`removing ${this.dir} failed: ${error}`);
		}
		if (unfinished.length > 0)
			throw new Error(`The isolated daemon's teardown did not finish: ${unfinished.join("; ")}`);
	}

	/**
	 * Points the env back to what it was before this fixture, in whatever order overlapping fixtures go. While the env
	 * names this fixture's dir, both variables get the values from before this fixture. Otherwise the fixture set up
	 * while the env named this one's dir takes this one's previous values over, so that it points the env back past
	 * this one; when neither holds, something else set the env since, and it stays as it is.
	 */
	#restoreEnv(): void {
		const holders = IsolatedDaemon.#envHolders;
		const at = holders.indexOf(this);
		if (at >= 0) holders.splice(at, 1);
		if (process.env[DAEMON_DIR_ENV] === this.dir) {
			putEnv(DAEMON_DIR_ENV, this.#previousDir);
			putEnv(DAEMON_TCP_ENV, this.#previousTcp);
			return;
		}
		const above = holders.find(holder => holder.#previousDir === this.dir);
		if (above) {
			above.#previousDir = this.#previousDir;
			above.#previousTcp = this.#previousTcp;
		}
	}
}
