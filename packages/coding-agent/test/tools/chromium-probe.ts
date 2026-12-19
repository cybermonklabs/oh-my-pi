import { onTestFinished } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findFreeCdpPort, waitForCdp } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { type ChildProcess, ptree } from "@oh-my-pi/pi-utils";
import { ensureChromiumExecutable } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import puppeteer, { type Browser, type LaunchOptions, TimeoutError } from "puppeteer-core";

/**
 * Whether the Chromium puppeteer resolves can actually execute on this host.
 * CI runners without Chrome's system libraries (libnspr4 & co.) hold the
 * downloaded binary but cannot exec it. A wrapper can also print a version
 * without starting Chrome, so Linux requires a live headless CDP endpoint.
 */
async function chromiumCanLaunch(): Promise<boolean> {
	try {
		const executable = await ensureChromiumExecutable();
		if (!executable) return false;
		// Only Linux runs the exec probe. Elsewhere the resolved candidate is a
		// GUI application path, and running it is the hazard
		// `isChromiumExecutable()` already refuses for the same reason (#8445): a
		// GUI `chrome.exe --version` prints nothing to a detached stdout and does
		// not exit, so this spawnSync never returns and every importing suite
		// hangs during module evaluation. Check the file instead, so a stale
		// PUPPETEER_EXECUTABLE_PATH — which `ensureChromiumExecutable()` hands
		// back unvalidated — still skips the suites rather than failing them at
		// launch.
		if (process.platform !== "linux") return (await fs.stat(executable)).isFile();
		return await chromiumCdpAvailable(executable);
	} catch {
		return false;
	}
}

/**
 * Whether a disposable headless launch of `executable` can run on this host. Only evidence that it cannot
 * skips the browser suites: the spawn fails, or Chrome exits before its CDP endpoint answers (code 127 for a
 * missing libnspr4, or a wrapper that prints a version without starting Chrome). An exit ends the wait at once:
 * polling on would let a concurrent test server that grabs the freed port answer `/json/version` with 200 and
 * pass the probe falsely.
 *
 * A wait that runs out while the launched browser is still running is no such evidence: a loaded host starts
 * Chrome slowly, and skipping then would read as a pass. It counts as available, so the suites run and fail
 * for real if the browser is broken.
 */
export async function chromiumCdpAvailable(executable: string, timeoutMs = 5000): Promise<boolean> {
	const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-chromium-probe-"));
	let child: ChildProcess | undefined;
	try {
		const port = await findFreeCdpPort();
		child = ptree.spawn(
			[
				executable,
				"--headless=new",
				"--no-sandbox",
				"--no-first-run",
				"--no-default-browser-check",
				`--user-data-dir=${userDataDir}`,
				`--remote-debugging-port=${port}`,
				"about:blank",
			],
			{ stdin: "ignore", detached: true, subreaper: true },
		);
		const exited = new AbortController();
		child.exited.then(
			() => exited.abort(),
			() => exited.abort(),
		);
		try {
			await waitForCdp(`http://127.0.0.1:${port}`, timeoutMs, exited.signal);
		} catch {
			// The wait ends on Chrome's exit or on running out; only the exit says Chrome cannot run here.
			return !exited.signal.aborted && child.exitCode === null;
		}
		return true;
	} catch {
		return false;
	} finally {
		if (child) {
			child.kill(undefined, -1);
			await child.wait({ allowAbort: true, allowNonZero: true });
		}
		await fs.rm(userDataDir, { recursive: true, force: true });
	}
}

/**
 * Launch arguments for every test Chromium: `--no-sandbox`, as {@link chromiumCdpAvailable}
 * probes and omp's own headless launches run. A host that forbids unprivileged user namespaces
 * (Ubuntu 23.10+ AppArmor) cannot start Chrome's sandbox, so the probe passes and a sandboxed
 * launch then dies with "No usable sandbox!".
 */
export const TEST_CHROMIUM_ARGS = ["--no-sandbox"];

/** Free space `/dev/shm` must have to hold test profiles; a container's default `/dev/shm` (64 MiB) falls short. */
const MEMORY_PROFILE_MIN_FREE_BYTES = 256 * 1024 * 1024;

/**
 * A new profile directory for a test Chromium that loads an unpacked extension, in memory (`/dev/shm`) where the
 * host has one with room for it, else in the temp directory. The caller removes it.
 *
 * A new profile creates its extension stores (LevelDB databases, each file flushed with fdatasync) on the same task
 * sequence that installs an unpacked extension, so `Extensions.loadUnpacked` and the extension's service worker
 * wait for those flushes. Where the profile's disk is slow to flush, as on a loaded CI runner or build node whose
 * filesystem journal holds Chromium's file threads for seconds, the worker came after the 15 s a test gives it.
 * A throwaway profile needs nothing on a disk; in memory each flush returns at once.
 */
export async function makeTestProfileDir(prefix: string): Promise<string> {
	if (process.platform === "linux") {
		try {
			const { bavail, bsize } = await fs.statfs("/dev/shm");
			if (bavail * bsize >= MEMORY_PROFILE_MIN_FREE_BYTES) return await fs.mkdtemp(path.join("/dev/shm", prefix));
		} catch {
			// No usable /dev/shm on this host: the temp directory below.
		}
	}
	return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** A test Chromium's extension was not ready within its fixture's one readiness deadline. */
export class ExtensionNotReadyError extends Error {
	override name = "ExtensionNotReadyError";
}

/**
 * How long a failed readiness wait gives the browser's graceful shutdown (the killed launch settling, or
 * `browser.close()`) before it kills the browser's process group and fails anyway. Puppeteer's own close waits this
 * long before it force-kills (tools/browser/launch.ts).
 */
export const CANCEL_GRACE_MS = 5_000;

/** How long the diagnostic profile scan after an unfinished shutdown may take before it is left out. */
const SCAN_LIMIT_MS = 1_000;

/**
 * Pids of the processes whose command line passes `--user-data-dir=<userDataDir>`. Linux only (it reads /proc);
 * elsewhere it throws rather than report an empty table. Chrome rewrites its process title into one space-joined
 * string, so the flag is matched as a substring that starts after a NUL, a space or the start and ends at a space,
 * a NUL or the end, not as one argv element. It finds what names the profile, not every process the browser
 * started: {@link processGroupAlive} answers that.
 */
export async function browsersUsing(userDataDir: string): Promise<number[]> {
	if (process.platform !== "linux") throw new Error("browsersUsing reads /proc, which only Linux has");
	const flag = `--user-data-dir=${userDataDir}`;
	const found: number[] = [];
	for (const entry of await fs.readdir("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const cmdline = await fs.readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "");
		for (let at = cmdline.indexOf(flag); at !== -1; at = cmdline.indexOf(flag, at + 1)) {
			const before = at === 0 ? undefined : cmdline[at - 1];
			const next = cmdline[at + flag.length];
			if (
				(before === undefined || before === " " || before === "\0") &&
				(next === undefined || next === " " || next === "\0")
			) {
				found.push(Number(entry));
				break;
			}
		}
	}
	return found;
}

/**
 * Whether any process of the browser that `pid` started is still alive. On Linux and macOS Puppeteer starts the
 * browser as the leader of its own process group (detached), so this asks whether that group has a member. Windows
 * has no process groups: there it walks the process table for `pid` and every process descended from it.
 */
export async function processGroupAlive(pid: number): Promise<boolean> {
	if (process.platform !== "win32") {
		try {
			process.kill(-pid, 0);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
			if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
			throw error;
		}
	}
	const listing = Bun.spawnSync([
		"powershell",
		"-NoProfile",
		"-Command",
		"Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress",
	]);
	if (listing.exitCode !== 0) throw new Error(`listing processes failed: ${listing.stderr.toString()}`);
	const rows = JSON.parse(listing.stdout.toString()) as Array<{ ProcessId: number; ParentProcessId: number }>;
	const tree = new Set([pid]);
	for (let grew = true; grew;) {
		grew = false;
		for (const row of rows) {
			if (tree.has(row.ParentProcessId) && !tree.has(row.ProcessId)) {
				tree.add(row.ProcessId);
				grew = true;
			}
		}
	}
	return rows.some(row => tree.has(row.ProcessId));
}

/** The clock and timers {@link launchWithExtensionReady} runs on: its deadlines are times on it. */
export interface DeadlineClock {
	now(): number;
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

/** `performance.now()` and the global timers. */
const REAL_CLOCK: DeadlineClock = {
	now: () => performance.now(),
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Test seams of {@link launchWithExtensionReady}. */
export interface LaunchWithExtensionReadySeams {
	/** Starts the browser; Puppeteer's launch. Aborting `options.signal` kills the browser's process group. */
	launch?: (options: LaunchOptions) => Promise<Browser>;
	/** How long the browser's graceful shutdown may take after a failure, within `shutdownBy`. */
	graceMs?: number;
	/** Lists processes still using the profile, for the message of an unconfirmed shutdown; {@link browsersUsing}. */
	scan?: (userDataDir: string) => Promise<number[]>;
	/** The clock its deadlines are times on, and its timers; `performance.now()` and the global timers. */
	clock?: DeadlineClock;
}

/**
 * When a {@link launchWithExtensionReady} call must end, as times on its clock: `performance.now()` times (monotonic,
 * absolute) unless a test passes its own clock.
 */
export interface ExtensionReadyDeadlines {
	/** The extension must be ready by then. */
	readyBy: number;
	/** A failure's shutdown and its diagnostics end by then; `readyBy` plus {@link CANCEL_GRACE_MS} if not given. */
	shutdownBy?: number;
	/** Aborting it fails the call as at the deadline: the fixture that started the launch is closing. */
	cancel?: AbortSignal;
}

/**
 * Prepare and launch a test Chromium that loads unpacked extensions (`enableExtensions` in the options `prepare`
 * returns: the profile, its preferences, the executable), then run `ready`, the fixture's own wait for its extension,
 * all by `deadlines.readyBy`. The launch includes the install: the puppeteer-core patch awaits
 * `Extensions.loadUnpacked`, which Chromium answers only once its extension file task sequence has written the new
 * profile's extension stores, and a slow disk can hold that for a minute. (Upstream's puppeteer-core does not await
 * it: a port launches with `enableExtensions: true` and calls `browser.installExtension` inside `ready`.)
 *
 * At the deadline, or when `deadlines.cancel` aborts, the call rejects with {@link ExtensionNotReadyError}, naming
 * the step still waiting and the time it had taken; a Puppeteer timeout inside `ready` counts as the deadline too.
 * Any other failure keeps its own error. A preparation still running then starts no browser; what it makes is the
 * caller's to clean up (track the promise `prepare` returns). A launched browser's process group is killed (Puppeteer's
 * launch `signal`). Every failure then closes the browser, for at most {@link CANCEL_GRACE_MS} and never past
 * `shutdownBy`. A shutdown not confirmed in that time (the close did not finish or failed, or the launch rejected
 * before it handed over its browser) makes the call request a kill of the process group and say so, with any process
 * still using the profile (a scan bounded by `shutdownBy`, whose own failure only adds to the message). `ready` gets
 * the milliseconds left.
 */
export async function launchWithExtensionReady<T>(
	prepare: () => Promise<LaunchOptions>,
	{ readyBy, shutdownBy = readyBy + CANCEL_GRACE_MS, cancel }: ExtensionReadyDeadlines,
	ready: (browser: Browser, remainingMs: () => number) => Promise<T>,
	{
		launch = launchOptions => puppeteer.launch(launchOptions),
		graceMs = CANCEL_GRACE_MS,
		scan = browsersUsing,
		clock = REAL_CLOCK,
	}: LaunchWithExtensionReadySeams = {},
): Promise<{ browser: Browser; ready: T }> {
	const startedAt = clock.now();
	const remainingMs = () => Math.max(1, readyBy - clock.now());
	const since = () => Math.round(clock.now() - startedAt);
	let step = "the launch's preparation: its profile, preferences and executable";
	// Aborting this signal kills the browser's process group (@puppeteer/browsers' launch).
	const kill = new AbortController();
	let notReady: ExtensionNotReadyError | undefined;
	// Why the call failed as not ready: the deadline, or the fixture closing.
	let stopped: "at the deadline" | "when the fixture closed" | undefined;
	const fail = (why: string, reason: NonNullable<typeof stopped>) => {
		stopped ??= reason;
		notReady ??= new ExtensionNotReadyError(`${why}, still waiting for ${step}`);
		kill.abort(notReady);
	};
	const expire = () =>
		fail(
			`extension not ready ${since()} ms after launch (deadline ${Math.round(readyBy - startedAt)} ms)`,
			"at the deadline",
		);
	const onCancel = () => fail(`the fixture closed ${since()} ms after launch`, "when the fixture closed");
	// A fixture that is already closing, or a deadline already past, gets no browser.
	if (cancel?.aborted) throw new ExtensionNotReadyError(`the fixture closed before ${step}`);
	if (readyBy <= startedAt) {
		throw new ExtensionNotReadyError(
			`extension not ready: its deadline passed ${Math.round(startedAt - readyBy)} ms before ${step} could start`,
		);
	}
	const timer = clock.setTimeout(expire, readyBy - startedAt);
	cancel?.addEventListener("abort", onCancel, { once: true });
	const { promise: expired, reject: rejectExpired } = Promise.withResolvers<never>();
	kill.signal.addEventListener("abort", () => rejectExpired(kill.signal.reason), { once: true });
	expired.catch(() => undefined);
	// The preparation runs under the same deadline; one that ends after it starts no browser.
	const preparing = prepare();
	preparing.catch(() => undefined);
	let options: LaunchOptions;
	try {
		options = await Promise.race([preparing, expired]);
		// The deadline or a close can land in the same turn the preparation ends: still no browser then.
		if (kill.signal.aborted) throw kill.signal.reason;
	} catch (error) {
		clock.clearTimeout(timer);
		cancel?.removeEventListener("abort", onCancel);
		throw error;
	}
	step = "the launch: Chromium's start and its answer to Extensions.loadUnpacked";
	const launching = launch({ ...options, signal: kill.signal });
	launching.catch(() => undefined);
	let browser: Browser | undefined;
	try {
		browser = await Promise.race([launching, expired]);
		step = "the fixture's wait for the extension";
		return { browser, ready: await Promise.race([ready(browser, remainingMs), expired]) };
	} catch (error) {
		// The fixture's own wait ran out of the time left: the deadline, reached before the timer.
		if (error instanceof TimeoutError) expire();
		clock.clearTimeout(timer);
		const message = (value: unknown) => (value instanceof Error ? value.message : String(value));
		// Undefined once the browser has closed; else why its shutdown is not confirmed.
		const shutdown = (async (): Promise<string | undefined> => {
			let launched = browser;
			if (!launched) {
				try {
					launched = await launching;
				} catch (launchError) {
					// Puppeteer may have spawned Chromium before it rejected: nothing here shows it gone.
					return `the launch rejected before handing over its browser (${message(launchError)})`;
				}
			}
			try {
				await launched.close();
				return undefined;
			} catch (closeError) {
				return `closing it failed (${message(closeError)})`;
			}
		})();
		const graceStart = clock.now();
		const graceEnd = Math.min(graceStart + graceMs, shutdownBy);
		const graceWhy =
			graceEnd < graceStart + graceMs
				? "it did not finish by its shutdown deadline"
				: `it did not finish within ${graceMs} ms`;
		const { promise: graceOver, resolve: endGrace } = Promise.withResolvers<string>();
		const graceTimer = clock.setTimeout(() => endGrace(graceWhy), Math.max(0, graceEnd - graceStart));
		const unconfirmed = await Promise.race([shutdown, graceOver]);
		clock.clearTimeout(graceTimer);
		let note = "";
		if (unconfirmed !== undefined) {
			const killedNow = !kill.signal.aborted;
			kill.abort(new Error(`the browser's shutdown is not confirmed: ${unconfirmed}`));
			note = `; the browser's shutdown is not confirmed: ${unconfirmed}, ${killedNow ? "so a kill of its process group was requested" : `after a kill of its process group was requested ${stopped}`}`;
			if (options.userDataDir && process.platform === "linux")
				note += await scanNote(options.userDataDir, scan, shutdownBy, clock);
		}
		if (!notReady) {
			if (note && error instanceof Error) error.message += note;
			throw error;
		}
		throw new ExtensionNotReadyError(`${notReady.message}${note}`, {
			cause: error === notReady ? undefined : error,
		});
	} finally {
		clock.clearTimeout(timer);
		cancel?.removeEventListener("abort", onCancel);
	}
}

/**
 * Settles as `work` does, except that a rejection arriving once `closed` has aborted never settles. A fixture aborts
 * `closed` when it closes; a rejection after that reaches only a test body Bun already timed out, where nothing awaits
 * it, and Bun would charge it to no test ("Unhandled error between tests"). The test that owned the work has its
 * result: its timeout, and any cleanup error `closeWithTest` reports.
 */
export function settleUnlessClosed<T>(work: Promise<T>, closed: AbortSignal): Promise<T> {
	return work.catch((error: unknown) => {
		if (closed.aborted) return new Promise<T>(() => {});
		throw error;
	});
}

/**
 * Ends a fixture whose setup failed: closes it, then throws the setup's error, unless `closed` had already aborted
 * when the error arrived. Then the fixture's `closeWithTest` cleanup ran first (Bun timed the test out), and the
 * error (say, a handshake failing because that cleanup stopped the server) reaches only the abandoned test body:
 * the returned promise never settles, as {@link settleUnlessClosed}'s does.
 */
export async function failSetup(error: unknown, closed: AbortSignal, close: () => Promise<void>): Promise<never> {
	const abandoned = closed.aborted;
	await close();
	if (abandoned) return await new Promise<never>(() => {});
	throw error;
}

/**
 * `release` made safe to call twice: the first call runs it, and every call returns that run. A row's `finally` and
 * its fixture's timeout cleanup can both call it; whichever comes first releases.
 */
export function releaseOnce(release: () => Promise<unknown>): () => Promise<void> {
	let run: Promise<void> | undefined;
	return () =>
		(run ??= Promise.resolve()
			.then(release)
			.then(() => undefined));
}

/**
 * The message part naming processes still using `userDataDir`, from `scan`, bounded by {@link SCAN_LIMIT_MS} and by
 * `endBy` (a time on `clock`). A diagnostic only: a scan that throws, rejects or hangs never takes the place of the
 * error it is added to.
 */
async function scanNote(
	userDataDir: string,
	scan: (userDataDir: string) => Promise<number[]>,
	endBy: number,
	clock: DeadlineClock,
): Promise<string> {
	const limitMs = Math.min(SCAN_LIMIT_MS, endBy - clock.now());
	if (limitMs <= 0) return "; no time was left to scan for processes using its profile";
	const { promise: scanOver, resolve: endScan } = Promise.withResolvers<string>();
	const scanTimer = clock.setTimeout(
		() => endScan(`; the profile scan did not finish within ${Math.round(limitMs)} ms`),
		limitMs,
	);
	try {
		return await Promise.race([
			// Through a promise, so a scan that throws at once is caught as one that rejects.
			Promise.resolve()
				.then(() => scan(userDataDir))
				.then(
					left => (left.length > 0 ? `; processes ${left.join(", ")} still use its profile` : ""),
					(scanError: unknown) =>
						`; the profile scan failed: ${scanError instanceof Error ? scanError.message : String(scanError)}`,
				),
			scanOver,
		]);
	} finally {
		clock.clearTimeout(scanTimer);
	}
}

/**
 * Ties a fixture's cleanup to the test that is running: returns a `close()` that runs `cleanup` once, whoever calls
 * it first, and never throws, and registers it with `onTestFinished`, which awaits it and fails that test with its
 * error. A test body may call `close()` in `finally`; its own error comes first. A test that times out gets its
 * cleanup and its cleanup error at once, never the next test. Call it inside the test.
 */
export function closeWithTest(cleanup: () => Promise<void>, timeoutMs: number): () => Promise<void> {
	let closing: Promise<unknown> | undefined;
	const close = () =>
		(closing ??= cleanup().then(
			() => undefined,
			(error: unknown) => ({ error }),
		));
	onTestFinished(
		async () => {
			const failed = (await close()) as { error: unknown } | undefined;
			if (failed) throw failed.error;
		},
		{ timeout: timeoutMs },
	);
	return async () => {
		await close();
	};
}

/**
 * Run every cleanup step, each whether or not an earlier one failed, then throw an AggregateError of what failed,
 * in step order, its message naming each. The fixture's own failure, when given, leads that list, so neither hides
 * the other.
 */
export async function cleanUpAll(steps: Array<() => unknown>, failure?: { error: unknown }): Promise<void> {
	const errors: unknown[] = [];
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length === 0) return;
	const named = errors.map(error => (error instanceof Error ? error.message : String(error))).join("; ");
	if (failure)
		throw new AggregateError([failure.error, ...errors], `fixture failed, and so did its cleanup: ${named}`);
	throw new AggregateError(errors, `${errors.length} fixture cleanup step(s) failed: ${named}`);
}

/**
 * Wait until a Chromium a test launched with `--remote-debugging-port` (and `stderr: "pipe"`) answers CDP. The event
 * is the `DevTools listening on ws://…` line Chromium prints on stderr once that endpoint accepts connections; it
 * resolves with that WebSocket URL. Chromium exiting first rejects, with what it printed. There is no time limit of
 * its own: the test's timeout bounds a launch that never gets there. Stderr is read to its end, so Chromium never
 * blocks on a full pipe.
 */
export async function chromiumDevToolsListening(child: {
	stderr: ReadableStream<Uint8Array>;
	exited: Promise<number>;
}): Promise<string> {
	const listening = Promise.withResolvers<string>();
	void (async () => {
		const decoder = new TextDecoder();
		let printed = "";
		let found = false;
		for await (const chunk of child.stderr) {
			if (found) continue;
			printed += decoder.decode(chunk, { stream: true });
			const match = /DevTools listening on (ws:\/\/\S+)/.exec(printed);
			if (match?.[1]) {
				found = true;
				listening.resolve(match[1]);
			}
		}
		if (found) return;
		const code = await child.exited;
		listening.reject(
			new Error(
				`Chromium exited (code ${code}) before its DevTools endpoint was listening:\n${printed.slice(-2_000)}`,
			),
		);
	})().catch(error => listening.reject(error));
	return await listening.promise;
}

let probe: Promise<boolean> | undefined;

/**
 * Gate for tests that launch a real Chromium:
 *
 *     const CHROMIUM_AVAILABLE = await chromiumAvailable();
 *     describe.skipIf(!CHROMIUM_AVAILABLE)(…);
 *
 * The result is a promise rather than an awaited `export const`. A module whose
 * exports are initialized by top-level await hands the test runner a binding
 * that is still in its temporal dead zone when a second test file in the same
 * process imports it, and that file dies during registration with "Cannot
 * access 'CHROMIUM_AVAILABLE' before initialization". Awaiting in the importer
 * makes the wait part of that file's own evaluation, which the runner does
 * sequence. The probe runs once per process.
 */
export function chromiumAvailable(): Promise<boolean> {
	probe ??= chromiumCanLaunch();
	return probe;
}

let visibleProbe: Promise<boolean> | undefined;

/**
 * Gate for tests that launch a *headful* Chromium (`headless: false`).
 *
 * `chromiumAvailable()` checks a headless launch on Linux, which needs no
 * display and cannot gate a headful launch. On a
 * GH-hosted ubuntu runner there is no X server and no xvfb in the workflow,
 * so `puppeteer.launch({ headless: false })` throws "Missing X server or
 * $DISPLAY" and the suite fails rather than skipping. Require a display on
 * Linux; macOS and Windows launch headful without one.
 *
 * Same promise-not-awaited-const shape as `chromiumAvailable()`, for the same
 * temporal-dead-zone reason.
 */
export function visibleBrowserAvailable(): Promise<boolean> {
	visibleProbe ??= (async () => {
		if (!(await chromiumAvailable())) return false;
		if (process.platform !== "linux") return true;
		return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
	})();
	return visibleProbe;
}
