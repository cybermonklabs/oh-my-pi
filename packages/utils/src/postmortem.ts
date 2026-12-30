/**
 * Cleanup and postmortem handler utilities.
 *
 * This module provides a system for registering and running cleanup callbacks
 * in response to process exit, signals, or fatal exceptions. It is intended to
 * allow reliably releasing resources or shutting down subprocesses, files, sockets, etc.
 */

import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";
import { APP_NAME } from "./dirs";
import * as logger from "./logger";
import { restoreTerminalStderr } from "./stderr-guard";
import { toError } from "./type-guards";

/** `SIGALRM`, and the handler value that restores a signal's default action. */
const SIGALRM = 14;
const SIG_DFL = 0;

// Cleanup reasons, in order of priority/meaning.
export enum Reason {
	PRE_EXIT = "pre_exit", // Pre-exit phase (not used by default)
	EXIT = "exit", // Normal process exit
	SIGINT = "sigint", // Ctrl-C or SIGINT
	SIGTERM = "sigterm", // SIGTERM
	SIGHUP = "sighup", // SIGHUP
	UNCAUGHT_EXCEPTION = "uncaught_exception", // Fatal exception
	UNHANDLED_REJECTION = "unhandled_rejection", // Unhandled promise rejection
	MANUAL = "manual", // Manual cleanup (not triggered by process)
}

interface CleanupRegistration {
	id: string;
	callback: (reason: Reason) => Promise<void> | void;
	exitOnly: boolean;
	/** How long a pass waits for this callback, when longer than {@link CLEANUP_DEADLINE_MS}. */
	deadlineMs: number | undefined;
	/** Printed to stderr when exit waits on this callback alone; see {@link CleanupRegistrationOptions.waitMessage}. */
	waitMessage: string | undefined;
	/** Started only once every other callback of the pass has settled; see {@link CleanupRegistrationOptions.afterOthers}. */
	afterOthers: boolean;
	/** Called when a pass ends before this `afterOthers` callback started; see {@link CleanupRegistrationOptions.onNotStarted}. */
	onNotStarted: ((reason: Reason) => void) | undefined;
	cancelled: boolean;
	lastPass: number;
}

/** The deadline of one cleanup pass, which callbacks with their own `deadlineMs` hold open. */
interface CleanupPassDeadline {
	/**
	 * Open a hold of `deadlineMs` on the pass, before the work it covers starts: a callback's
	 * synchronous work runs under its own allowance, not under whatever bound the pass had before it
	 * was registered. Returns a function to bind the hold to the work's promise, which closes it when
	 * that settles; binding nothing closes it at once. A `waitMessage` is printed to stderr if the
	 * pass is still waiting on this hold once every other callback has finished.
	 * `openHold` returns a no-op binding function and grants no time if the pass has settled or
	 * ended, or if `deadlineMs` is non-finite or non-positive.
	 */
	openHold(deadlineMs: number, waitMessage?: string): (pending: Promise<unknown> | void) => void;
	/** Whether a callback with its own deadline still holds the pass open. */
	extended(): boolean;
}

type CleanupDiagnostic = { kind: "failure"; reason: unknown; id?: string } | { kind: "timeout"; reason: Reason };

function reportCleanupDiagnostic(diagnostic: CleanupDiagnostic): void {
	try {
		if (diagnostic.kind === "timeout") {
			logger.error("Cleanup deadline exceeded; proceeding with exit", { reason: diagnostic.reason });
			return;
		}
		const { reason, id } = diagnostic;
		const err = toError(reason);
		const context: Record<string, unknown> = { err, stack: err.stack };
		if (id !== undefined) context.id = id;
		logger.error("Cleanup callback failed", context);
	} catch {
		// An unreportable callback error cannot replace the pass's outcome.
	}
}

function recordCleanupDiagnostic(diagnostic: CleanupDiagnostic): void {
	if (activeCleanupDiagnostics) activeCleanupDiagnostics.push(diagnostic);
	else reportCleanupDiagnostic(diagnostic);
}

// Active cleanup callbacks in registration order. Registrations survive
// keep-alive passes; `lastPass` enforces at-most-once invocation per pass.
const callbackList: CleanupRegistration[] = [];
// Tracks cleanup run state (to prevent recursion/reentry issues).
let cleanupStage: "idle" | "running" | "complete" = "idle";
let cleanupPass = 0;
let activeCleanupReason: Reason | undefined;
let activeCleanupKeepAlive = false;
// Promises of callbacks invoked late (registered while a pass runs), joined by
// the active pass before it settles so `cleanup()`/signal exits await them.
let activeLatePromises: Promise<void>[] | undefined;
// The late callbacks of the running pass that are not `afterOthers`: its `afterOthers` callbacks wait for them too.
let activeLateOthers: Promise<void>[] | undefined;
// Hold raw diagnostics until the active pass or its reserved exit continuation settles.
let activeCleanupDiagnostics: CleanupDiagnostic[] | undefined;
// Settles once every callback of the running pass that is not `afterOthers` has settled, late ones included.
let activeOthersSettled: Promise<void> | undefined;
// Deadline of the running pass, so callbacks invoked late can extend it too.
let activePassDeadline: CleanupPassDeadline | undefined;
interface ActiveCleanupPass {
	watchdog: CleanupWatchdog;
	diagnostics: CleanupDiagnostic[];
	arm(): void;
	/** The `afterOthers` callbacks registered while this pass runs that have not started yet. */
	lateLast: Set<CleanupRegistration>;
	/**
	 * Tell each `afterOthers` callback of this pass that has not started, and that the pass would have run,
	 * that it never will (its `onNotStarted`), once each: at the pass's deadline, and where the process exits
	 * before the pass ends (a forced fatal exit, or an `exit` event, past which nothing asynchronous runs).
	 * `exitReason` says the process exits past this call, and why: a keep-alive pass leaves its `exitOnly`
	 * callbacks to the exit pass after it, which then never runs, so they are told as well, with that reason.
	 */
	reportNotStarted(exitReason?: Reason): void;
}
let activePass: ActiveCleanupPass | undefined;
const CLEANUP_DEADLINE_MS = 10_000;
/**
 * Symbol stamped by the extension-load guard onto the throwing replacement it
 * installs over `process.exit` / `process.reallyExit`, carrying the native
 * primitive that replacement shadows.
 *
 * Host-owned shutdown ({@link exitProcess}) reads through it so a signal that
 * lands while the guard is active still terminates the process (#6488), while
 * a signal that lands after the guard has restored the native exit also
 * terminates cleanly (#7393). `Symbol.for` so it survives duplicate module
 * instances across bundles/realms.
 */
export const NATIVE_PROCESS_EXIT = Symbol.for("omp.postmortem.nativeProcessExit");

type HardExitFn = (code?: number) => never;

/**
 * Walk a guarded exit primitive down to the native it shadows.
 *
 * `withHostGuard` stamps each throwing replacement with the primitive it
 * shadows under {@link NATIVE_PROCESS_EXIT}; nested guard windows stack, so a
 * single unwrap can still land on another throwing stub. Follow the chain
 * (cycle-guarded) until a link carries no stamp — that link is native.
 */
function nativeHardExit(fn: HardExitFn | undefined): HardExitFn | undefined {
	let current = fn;
	const seen = new Set<HardExitFn>();
	while (typeof current === "function" && !seen.has(current)) {
		seen.add(current);
		const behind = Reflect.get(current, NATIVE_PROCESS_EXIT);
		if (typeof behind !== "function") return current;
		current = behind as HardExitFn;
	}
	return typeof current === "function" ? current : undefined;
}

/**
 * How long the shutdown may take past the allowance its cleanup pass asked for, before the kernel
 * ends the process: the report and the exit, and nothing else, happen in this time.
 *
 * A shutdown is bounded by its pass's allowance plus this. The JavaScript deadline bounds only
 * callbacks that give the thread back, and nothing bounded the rest until #16683: the runtime's own
 * teardown runs inside the exit primitive (its SQLite databases are checkpointed and closed there),
 * a synchronous callback can hold the thread through every timer, and a final write to a full pipe
 * blocks where no timer runs either. Measured on release c849ea34: 6 of 36 omp processes stopped
 * with SIGTERM were still alive 60 s later and needed SIGKILL, each with `[Stopped by SIGTERM]` and
 * the recovery hint on its screen, which `exitAfterSignal` writes once its pass has settled.
 */
const HARD_EXIT_DEADLINE_SECONDS = 10;
const HARD_EXIT_DEADLINE_MS = HARD_EXIT_DEADLINE_SECONDS * 1000;

/**
 * The longest a cleanup pass can hold the kernel's deadline open, however many holds it admits.
 *
 * Holds open one after another could otherwise postpone the exit for ever: each one re-arms the
 * alarm as it opens, and a successor registered before the pass expires starts the count again.
 * Nothing in this tree does that today — the OAuth refresher stops admitting work while it drains —
 * so this bounds the registration API rather than a caller that exists. It leaves room for the
 * longest allowance any caller registers (125 s) to open well into a pass.
 *
 * It is a cap on a chain, not on one hold, so it does not bring a stop under a supervisor's cutoff:
 * the OAuth refresher's single 125 s hold arms the kernel at about 135 s, and a supervisor that
 * reaches for SIGKILL at 60 s (systemd's `TimeoutStopSec`, the CLI restart's own wait) kills a
 * process that is draining a refresh. That allowance is deliberate — losing a rotation in flight
 * costs more than the kill — and it is the one case where a stop can outlast such a cutoff:
 * everything else ends within the pass's 10 s deadline plus the 10 s exit window. An operator
 * sizing a stop cutoff sizes it against the longest `deadlineMs` any registration asks for.
 */
const SHUTDOWN_WATCHDOG_MAX_MS = 180_000;

interface CleanupWatchdog {
	/**
	 * When the first pass that made this watchdog reaches its JavaScript deadline: {@link CLEANUP_DEADLINE_MS} after
	 * it started. An exit pass that joins a running keep-alive pass inherits this deadline with the watchdog.
	 */
	readonly passDeadlineAt: number;
	readonly baseDeadlineAt: number;
	readonly capAt: number;
	/** The selected absolute deadline before rounding or applying the floor. */
	deadlineAt: number;
}

/**
 * An expired deadline still arms for one second. `alarm(0)` would cancel the watchdog.
 */
const EXIT_WATCHDOG_MIN_SECONDS = 1;

interface ExitWatchdogOps {
	alarm(seconds: number): number;
	signal(signal: number, handler: number): number;
}

let exitWatchdogOpsCache: ExitWatchdogOps | null | undefined;
/** A test override of the libc ops; a fake records the seconds each arm requests. `undefined` reads libc. */
let exitWatchdogOpsOverride: ExitWatchdogOps | null | undefined;
/** The expiry requested from the kernel, after rounding up to whole seconds. */
let armedWatchdog: { expiresAt: number; capAt: number | undefined } | undefined;

/** `alarm(2)` and `signal(2)`; `null` where they cannot be reached, which leaves the watchdog inert. */
function exitWatchdogOps(): ExitWatchdogOps | null {
	if (exitWatchdogOpsOverride !== undefined) return exitWatchdogOpsOverride;
	if (exitWatchdogOpsCache !== undefined) return exitWatchdogOpsCache;
	exitWatchdogOpsCache = null;
	// Windows has no alarm(2); a hard exit there ends the process without this.
	if (process.platform === "win32") return exitWatchdogOpsCache;
	// The platform loader's search path and preload rules apply, including LD_LIBRARY_PATH and LD_PRELOAD.
	const candidates =
		process.platform === "darwin" ? ["libSystem.B.dylib", "/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
	for (const candidate of candidates) {
		try {
			const libc = dlopen(candidate, {
				alarm: { args: [FFIType.u32], returns: FFIType.u32 },
				signal: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
			});
			exitWatchdogOpsCache = libc.symbols as unknown as ExitWatchdogOps;
			return exitWatchdogOpsCache;
		} catch {
			// Try the next candidate; the watchdog stays inert if none load.
		}
	}
	return exitWatchdogOpsCache;
}

/** Substitute the kernel-alarm ops, for a test that asserts the seconds each arm requests. Restores on `undefined`. */
export function setExitWatchdogOpsForTest(ops: ExitWatchdogOps | null | undefined): void {
	exitWatchdogOpsOverride = ops;
	armedWatchdog = undefined;
}

/**
 * Ask the kernel to end this process in `seconds`, or cancel at `0`: `SIGALRM` restored to its
 * default action, which terminates, then `alarm(seconds)`, which replaces any alarm pending.
 *
 * No timer of this process can bound its own shutdown. A synchronous cleanup callback blocks the
 * thread that would run the deadline, and the exit primitive does not return at all, so no callback,
 * worker message or `setTimeout` of ours runs again (measured: a worker thread armed and
 * acknowledged before the exit still never fired). The kernel's timer needs no thread, no event loop
 * and no allocation, and it keeps running while this process is blocked in an interruptible syscall.
 * A process that ends first never reaches the alarm, so a normal exit keeps its own status; one the
 * alarm ends dies by `SIGALRM` (status 142), which a parent waiting for the process reads as gone,
 * as `SIGKILL` is.
 *
 * Two FFI details are load-bearing. `signal(SIGALRM, SIG_DFL)` must come first: in Bun 1.4.5 an
 * `alarm()` with no handler installed is a no-op, and it also undoes a `trap "" ALRM` this process
 * could have inherited, which would otherwise swallow the signal. What it cannot beat: a caller that
 * blocks `SIGALRM` in its signal mask defers the kill (no code in this tree does); a thread parked in
 * an uninterruptible `D`-state syscall takes neither `SIGALRM` nor `SIGKILL` until it leaves that
 * state; and a synchronous callback blocks the work that would register a longer allowance, so a
 * block past the bound then running ends the process before that allowance exists (measured: a 3 s
 * block, then the drain's 125 s hold arming at 3.002 s — a 20 s block would not have got there).
 *
 * Only a process that installed the signal handlers arms this, and only from its main thread: a host
 * that embeds this module keeps its own lifecycle, and `alarm(2)` is process-wide, so a worker's
 * teardown must not set a deadline for the process around it.
 */
function setWatchdogSeconds(seconds: number, mode: "set" | "tighten" = "set", capAt = armedWatchdog?.capAt): void {
	if (!processHandlersInstalled || !Bun.isMainThread) return;
	const libc = exitWatchdogOps();
	if (!libc) return;
	const wanted = Math.max(0, Math.ceil(seconds));
	const now = performance.now();
	if (wanted > 0 && armedWatchdog && capAt !== undefined && now >= capAt) return;
	if (
		wanted > 0 &&
		mode === "tighten" &&
		armedWatchdog &&
		armedWatchdog.expiresAt > now &&
		armedWatchdog.expiresAt <= now + wanted * 1000
	) {
		// Keep an earlier alarm. Reading and restoring it rounds up and could renew a one-second arm.
		return;
	}
	try {
		libc.signal(SIGALRM, SIG_DFL);
		// A hard exit can inherit an alarm we did not arm. Reading it cancels it, so restore
		// the shorter bound. An alarm we armed ourselves already has a known expiry.
		const remaining = mode === "tighten" && !armedWatchdog ? libc.alarm(0) : 0;
		const armed = remaining > 0 ? Math.min(remaining, wanted) : wanted;
		libc.alarm(armed);
		armedWatchdog = armed > 0 ? { expiresAt: performance.now() + armed * 1000, capAt } : undefined;
	} catch {
		// A watchdog that cannot be armed must not stop the shutdown it guards.
	}
}

function createCleanupWatchdog(): CleanupWatchdog {
	const startedAt = performance.now();
	const passDeadlineAt = startedAt + CLEANUP_DEADLINE_MS;
	const baseDeadlineAt = passDeadlineAt + HARD_EXIT_DEADLINE_MS;
	const capAt = startedAt + SHUTDOWN_WATCHDOG_MAX_MS + HARD_EXIT_DEADLINE_MS;
	return { passDeadlineAt, baseDeadlineAt, capAt, deadlineAt: baseDeadlineAt };
}

/** Apply a deadline already selected by the pass. A spent deadline may only tighten the alarm. */
function armWatchdogForPass(watchdog: CleanupWatchdog): void {
	const remainingSeconds = (watchdog.deadlineAt - performance.now()) / 1000;
	setWatchdogSeconds(
		Math.max(EXIT_WATCHDOG_MIN_SECONDS, remainingSeconds),
		remainingSeconds <= 0 ? "tighten" : "set",
		watchdog.capAt,
	);
}

/** Give the report and exit up to 10 s from the time that remains on the pass's deadline. */
function armExitWindow(deadlineAt: number): void {
	const remainingSeconds = (deadlineAt - performance.now()) / 1000;
	setWatchdogSeconds(
		Math.min(HARD_EXIT_DEADLINE_SECONDS, Math.max(EXIT_WATCHDOG_MIN_SECONDS, remainingSeconds)),
		"tighten",
	);
}

export interface SuspendedShutdownWatchdog {
	readonly seconds: number;
	readonly capAt: number | undefined;
}

/**
 * Cancel the kernel alarm and return its remaining seconds and original cap. `alarm(2)` survives
 * `execvp(3)`, so the restart suspends it immediately before replacing the process image.
 *
 * `execvp` does not return on success, so every return from it is a failure, and the caller gives
 * the deadline back with {@link resumeShutdownWatchdog}: a shutdown already running must not lose
 * its bound because a restart tried to exec and could not (measured: a missing executable left a
 * pending callback blocked and the process alive to its supervisor's kill).
 *
 * A signal delivered between the suspend and `execve` is lost with the old image, and this does not
 * close that: the replacement keeps the pid and runs on. Blocking the signal across the gap would
 * make it worse rather than better, because `execve` keeps both the signal mask and any pending
 * signal: the replacement would start with that signal blocked and pending, unable to be stopped by
 * it at all, and a restart that execs a different build (a version switch, which is what restarts
 * are for) could not be relied on to unblock it. The gap is one syscall wide and the caller that
 * opens it is the restart, which is itself a stop-and-start; what the operator loses is the
 * distinction between the two.
 */
export function suspendShutdownWatchdog(): SuspendedShutdownWatchdog | undefined {
	if (!processHandlersInstalled || !Bun.isMainThread) return undefined;
	const libc = exitWatchdogOps();
	if (!libc) return undefined;
	try {
		const seconds = libc.alarm(0);
		const capAt = armedWatchdog?.capAt;
		armedWatchdog = undefined;
		return seconds > 0 ? { seconds, capAt } : undefined;
	} catch {
		return undefined;
	}
}

/** Give back the deadline {@link suspendShutdownWatchdog} took, still subject to its original cap. */
export function resumeShutdownWatchdog(suspended: SuspendedShutdownWatchdog | undefined): void {
	if (!suspended) return;
	const { seconds, capAt } = suspended;
	const remaining =
		capAt === undefined
			? seconds
			: Math.min(seconds, Math.max(EXIT_WATCHDOG_MIN_SECONDS, (capAt - performance.now()) / 1000));
	setWatchdogSeconds(remaining, "set", capAt);
}

/**
 * Bound the hard exit without lengthening a window the shutdown is already in: the report and the
 * exit share one {@link HARD_EXIT_DEADLINE_SECONDS}, so a report that spent 7 s of it leaves the
 * exit 3, not another 10. A caller that exits on its own, with no shutdown window running, gets the
 * full bound.
 */
function armHardExitWatchdog(): void {
	setWatchdogSeconds(HARD_EXIT_DEADLINE_SECONDS, "tighten");
}

/**
 * Hard-exit the process through the native primitive, resolved on every call.
 *
 * The native exit is deliberately re-resolved here rather than bound at module
 * load: the extension/hook loader's `withHostGuard` transiently swaps
 * `process.reallyExit`/`process.exit` for a stub that throws
 * `ExtensionExitError`, and the shipped bundle defers this module's evaluation
 * until first access — which can land inside that guard window, so binding at
 * init could freeze the throwing stub forever and turn every later shutdown
 * (SIGHUP/SIGINT/fatal) into an unhandled-rejection loop (#7393). When the
 * guard is active the stub carries the native exit under
 * {@link NATIVE_PROCESS_EXIT} (#6488).
 *
 * Both globals are reinstalled to their natives before exiting: Bun's
 * `process.exit` re-reads `process.reallyExit` at call time, so exiting through
 * one primitive while its sibling still holds the throwing stub re-enters the
 * guard and loops the rejection storm (#11789). After restoring, `reallyExit`
 * (the low-level primitive) is preferred; `process.exit` and finally `SIGKILL`
 * are fallbacks so a poisoned or absent chain can never leave the process alive.
 *
 * Buffered log records are written first: `reallyExit` skips the `exit` event
 * the logger otherwise flushes on, which would drop the last batch on every
 * signal and fatal exit. The watchdog is armed before that flush, which writes
 * to a file descriptor that can itself block, and the record it writes names
 * the bound, so a process the kernel ends here says so in its log.
 */
export function exitProcess(code: number): never {
	armHardExitWatchdog();
	logger.debug("Hard exit; kernel watchdog armed", { code, deadlineSeconds: HARD_EXIT_DEADLINE_SECONDS });
	logger.flush();
	const reallyExit = nativeHardExit(typeof process.reallyExit === "function" ? process.reallyExit : undefined);
	const exit = nativeHardExit(process.exit as HardExitFn);
	if (reallyExit) process.reallyExit = reallyExit as typeof process.reallyExit;
	if (exit) process.exit = exit as typeof process.exit;
	try {
		reallyExit?.call(process, code);
	} catch {}
	try {
		exit?.call(process, code);
	} catch {}
	try {
		process.kill(process.pid, "SIGKILL");
	} catch {}
	throw new Error(`exitProcess(${code}) failed to terminate the process`);
}
let cleanupPromise: Promise<void> | undefined;
// Published before starting exit callbacks or scheduling the handoff from a running manual pass.
let shutdownCleanup: Promise<void> | undefined;
let invokingCleanupCallback = false;
let stdioDisconnectRegistrations = 0;

/** User-facing command printed after fatal or SIGTERM cleanup so interrupted work can be resumed. */
export interface FatalRecoveryHint {
	/** Stable label identifying the recoverable session or process. */
	label: string;
	/** Complete shell command the user can execute to resume the interrupted work. */
	command: string;
}

type FatalRecoveryHintProvider = () => FatalRecoveryHint | undefined;
const fatalRecoveryHintProviders = new Set<FatalRecoveryHintProvider>();

/** Whether {@link invokeCleanup} will run this registration in this pass, rather than skip it. */
function willInvoke(registration: CleanupRegistration, keepAlive: boolean, pass: number): boolean {
	if (registration.cancelled || registration.lastPass === pass) return false;
	return !(registration.exitOnly && keepAlive);
}

function invokeCleanup(
	registration: CleanupRegistration,
	reason: Reason,
	keepAlive: boolean,
	pass: number,
): Promise<void> | void {
	if (registration.cancelled || registration.lastPass === pass) return;
	if (registration.exitOnly && keepAlive) return;
	registration.lastPass = pass;
	const wasInvoking = invokingCleanupCallback;
	invokingCleanupCallback = true;
	try {
		return registration.callback(reason);
	} finally {
		invokingCleanupCallback = wasInvoking;
	}
}

/**
 * Internal: runs all registered cleanup callbacks for the given reason.
 * Ensures each registration is invoked at most once per pass, handles errors,
 * and prevents reentrancy.
 *
 * `keepAlive` marks a manual cleanup that keeps the process running (see
 * {@link cleanup}). Such a pass returns the stage to `idle`; registrations stay
 * active for later resources and the eventual real exit. Exit-only callbacks
 * skip keep-alive passes without consuming their registration. An exit-driven
 * pass instead settles to `complete` and stays there.
 *
 * Returns a Promise that settles after all cleanups complete or error out.
 */
function runCleanup(reason: Reason, keepAlive = false): Promise<void> {
	if (shutdownCleanup) return shutdownCleanup;
	switch (cleanupStage) {
		case "idle":
			return startCleanup(reason, keepAlive);
		case "running": {
			const running = cleanupPromise ?? Promise.resolve();
			if (keepAlive) return running;
			// Reserve the exit pass before the manual pass can return to idle. The reserved pass inherits the manual
			// pass's deadlines, its JavaScript deadline as well as the kernel's, and runs the exit-only callbacks it
			// skipped. So what it reports at that deadline (a lease left, named) comes inside the kernel's bound.
			const active = activePass;
			shutdownCleanup = running.then(() => startCleanup(reason, false, active));
			active?.arm();
			return shutdownCleanup;
		}
		case "complete":
			return Promise.resolve();
	}
}

function startCleanup(reason: Reason, keepAlive: boolean, inherited?: ActiveCleanupPass): Promise<void> {
	// A callback can request cleanup or exit synchronously. Publish this pass before invoking any.
	const completion = Promise.withResolvers<void>();
	cleanupPromise = completion.promise;
	if (!keepAlive) shutdownCleanup ??= completion.promise;
	cleanupStage = "running";

	const pass = ++cleanupPass;
	activeCleanupReason = reason;
	activeCleanupKeepAlive = keepAlive;
	// An exit-driven pass arms the kernel's deadline before any callback runs: a synchronous callback
	// that holds the thread (a store's own checkpoint, whose fsync stalls) runs before the pass
	// installs its JavaScript deadline and through every timer that deadline would use.
	//
	// A manual pass can be followed by an exec. Track its deadline without arming a kernel
	// alarm until an exit joins, since alarm(2) survives exec.
	const watchdog = inherited?.watchdog ?? createCleanupWatchdog();
	const openHolds = new Set<{ endsAt: number }>();
	let passDone = false;
	let watchdogArmed = !keepAlive;
	const rearmWatchdog = (): void => {
		if (passDone) return;
		let deadlineAt = watchdog.baseDeadlineAt;
		for (const hold of openHolds) deadlineAt = Math.max(deadlineAt, hold.endsAt + HARD_EXIT_DEADLINE_MS);
		deadlineAt = Math.min(deadlineAt, watchdog.capAt);
		if (deadlineAt === watchdog.deadlineAt) return;
		watchdog.deadlineAt = deadlineAt;
		if (watchdogArmed) armWatchdogForPass(watchdog);
	};
	const diagnostics = inherited?.diagnostics ?? [];
	const lateLast = new Set<CleanupRegistration>();
	const told = new Set<CleanupRegistration>();
	const passState: ActiveCleanupPass = {
		watchdog,
		diagnostics,
		arm(): void {
			if (watchdogArmed) return;
			watchdogArmed = true;
			armWatchdogForPass(watchdog);
		},
		lateLast,
		reportNotStarted(exitReason?: Reason): void {
			// What such a callback would have given back (a lease row) is then named rather than left behind in silence.
			// An `exitOnly` callback this keep-alive pass skipped, registered before it or while it runs, waits for the
			// exit pass after it; where the process exits now, that pass never runs.
			const exitOnes =
				keepAlive && exitReason !== undefined
					? callbackList.filter(registration => registration.afterOthers && registration.exitOnly)
					: [];
			for (const registration of [...lastOnes, ...lateLast, ...exitOnes]) {
				const exitOnly = exitReason !== undefined && registration.exitOnly;
				if (
					lastStarted.has(registration) ||
					told.has(registration) ||
					!willInvoke(registration, keepAlive && !exitOnly, pass)
				) {
					continue;
				}
				told.add(registration);
				try {
					registration.onNotStarted?.(exitOnly && exitReason !== undefined ? exitReason : reason);
				} catch {
					// A report that fails cannot replace the pass's outcome.
				}
			}
		},
	};
	activePass = passState;
	activeCleanupDiagnostics = diagnostics;
	if (inherited) rearmWatchdog();
	else if (watchdogArmed) armWatchdogForPass(watchdog);
	const late: Promise<void>[] = [];
	const lateOthers: Promise<void>[] = [];
	activeLatePromises = late;
	activeLateOthers = lateOthers;
	const reportDiagnostics = (): void => {
		// A reserved exit continuation still owns the same queue.
		if (activeCleanupDiagnostics === diagnostics) return;
		for (const diagnostic of diagnostics.splice(0)) recordCleanupDiagnostic(diagnostic);
	};
	let settled = false;
	const settle = (): void => {
		// Once per pass: `settle()` runs from the deadline race and from the callbacks' own completion,
		// and a pass that the deadline ended can reach it again when its last callback finishes.
		if (settled) return;
		settled = true;
		if (activeLatePromises === late) activeLatePromises = undefined;
		if (activeCleanupDiagnostics === diagnostics && !(keepAlive && shutdownCleanup)) {
			activeCleanupDiagnostics = undefined;
		}
		if (activeLateOthers === lateOthers) {
			activeLateOthers = undefined;
			activeOthersSettled = undefined;
		}
		if (cleanupPass !== pass) return;
		cleanupStage = keepAlive ? "idle" : "complete";
		if (keepAlive) {
			activeCleanupReason = undefined;
			activeCleanupKeepAlive = false;
		}
		// A joined manual pass has exit callbacks left to run under the inherited watchdog.
		if (!keepAlive) armExitWindow(watchdog.deadlineAt);
	};

	// The pass ends once every callback settles, or at the deadline: CLEANUP_DEADLINE_MS after it starts, or,
	// for an exit pass reserved while a keep-alive pass ran, that pass's own deadline, which it inherits with the
	// watchdog (that pass may have used all of it). It is held open while a callback with a longer `deadlineMs`
	// is still pending.
	const deadline = Promise.withResolvers<void>();
	const deadlineTimers: NodeJS.Timeout[] = [];
	let baseDeadlineElapsed = false;
	const expireIfDue = (): void => {
		if (passDone || !baseDeadlineElapsed || openHolds.size > 0) return;
		passDone = true;
		// An `afterOthers` callback the deadline kept from starting is told so, before the exit goes on.
		passState.reportNotStarted();
		diagnostics.push({ kind: "timeout", reason });
		settle();
		deadline.resolve();
		reportDiagnostics();
	};
	// Holds that still keep the pass open and have a message for the user. The
	// message is printed once the pass waits on nothing else, so a terminal owner
	// has already released the screen and the user sees why exit is slow.
	const announced: { message: string; until: number; open: () => boolean }[] = [];
	let othersSettled = false;
	const announce = (): void => {
		if (passDone || !othersSettled) return;
		for (const hold of announced.splice(0)) {
			if (!hold.open()) continue;
			const seconds = Math.max(1, Math.ceil((hold.until - performance.now()) / 1000));
			try {
				fs.writeSync(2, `${hold.message} (up to ${seconds} s)…\n`);
			} catch {}
		}
	};
	const passDeadline: CleanupPassDeadline = {
		openHold(deadlineMs, waitMessage) {
			// settle() can arm the exit window before the pass promise's finally marks passDone.
			if (settled || passDone || !Number.isFinite(deadlineMs) || deadlineMs <= 0) return () => {};
			// The hold opens before the work it covers runs, so that work's own synchronous part is
			// under this allowance: an allowance registered while the pass runs (an OAuth refresh that
			// starts after the signal) is honoured, which a bound sized before it existed would cut off.
			const hold = { endsAt: performance.now() + deadlineMs };
			openHolds.add(hold);
			rearmWatchdog();
			const close = (): void => {
				if (!openHolds.delete(hold)) return;
				rearmWatchdog();
				// Check on a later macrotask: when this was the last pending callback, the
				// pass completes first and no deadline is reported.
				deadlineTimers.push(setTimeout(expireIfDue, 0));
			};
			deadlineTimers.push(setTimeout(close, deadlineMs));
			if (waitMessage !== undefined) {
				announced.push({ message: waitMessage, until: hold.endsAt, open: () => openHolds.has(hold) });
				// On a later macrotask, so a callback that is already done closes first.
				if (othersSettled) deadlineTimers.push(setTimeout(announce, 0));
			}
			return pending => {
				if (!pending) {
					close();
					return;
				}
				pending.then(close, close);
			};
		},
		extended: () => !passDone && openHolds.size > 0,
	};
	activePassDeadline = passDeadline;

	// Snapshot the pass. Registrations added while a keep-alive cleanup runs are
	// invoked by register() when appropriate and remain active for later passes.
	const snapshot = callbackList.toReversed();
	const invoke = (registration: CleanupRegistration): Promise<void> => {
		const pending = Promise.try(() => {
			// The hold opens first: a callback that does synchronous work before it returns a promise
			// spends its own allowance on that work, not the bound the pass had without it.
			const bind =
				registration.deadlineMs !== undefined && willInvoke(registration, keepAlive, pass)
					? passDeadline.openHold(registration.deadlineMs, registration.waitMessage)
					: undefined;
			try {
				const pending = invokeCleanup(registration, reason, keepAlive, pass);
				bind?.(pending);
				return pending;
			} catch (error) {
				bind?.();
				throw error;
			}
		});
		// Capture the raw reason even if a peer is still pending when the deadline expires.
		void pending.catch(reason => recordCleanupDiagnostic({ kind: "failure", reason }));
		return pending;
	};
	const others = snapshot.filter(registration => !registration.afterOthers);
	const lastOnes = snapshot.filter(registration => registration.afterOthers);
	const lastStarted = new Set<CleanupRegistration>();
	// `afterOthers` callbacks start once every other callback of this pass has
	// settled, late ones included, and not at all once the pass has ended. The
	// promise is published before the others run, so an `afterOthers` callback
	// one of them registers waits for them too.
	const nonLast = Promise.withResolvers<void>();
	activeOthersSettled = nonLast.promise;
	const otherPromises = others.map(invoke);
	void (async () => {
		await Promise.allSettled(otherPromises);
		while (lateOthers.length > 0) await Promise.allSettled(lateOthers.splice(0));
		nonLast.resolve();
	})();
	const lastPromises = lastOnes.map(registration =>
		nonLast.promise.then(() => {
			if (passDone) return undefined;
			// A callback this pass skips (an `exitOnly` one, in a keep-alive pass) has not started: an exit that comes
			// while the pass still runs names it (see ActiveCleanupPass.reportNotStarted).
			if (willInvoke(registration, keepAlive, pass)) lastStarted.add(registration);
			return invoke(registration);
		}),
	);
	const promises = [...otherPromises, ...lastPromises];
	// A hold's wait line is printed once every other callback without a `deadlineMs` of its own has settled.
	// `afterOthers` callbacks are not among them: they start only once the hold itself has settled.
	void Promise.allSettled(otherPromises.filter((_, index) => others[index]?.deadlineMs === undefined)).then(() => {
		othersSettled = true;
		deadlineTimers.push(setTimeout(announce, 0));
	});

	const cleanupSettled = Promise.allSettled(promises).then(async () => {
		try {
			// Join any work registered while callbacks were running before closing admission.
			while (late.length > 0) await Promise.allSettled(late.splice(0));
		} finally {
			settle();
			reportDiagnostics();
		}
	});
	// An inherited deadline that has passed already ends the pass on the next macrotask: the callbacks above have
	// started, and the exit goes on to its report within the kernel's bound.
	const passDeadlineMs = inherited ? Math.max(0, watchdog.passDeadlineAt - performance.now()) : CLEANUP_DEADLINE_MS;
	deadlineTimers.push(
		setTimeout(() => {
			baseDeadlineElapsed = true;
			// The pass no longer waits on the other callbacks, so a hold still open is
			// what exit waits on; terminal owners released the screen synchronously.
			othersSettled = true;
			announce();
			expireIfDue();
		}, passDeadlineMs),
	);
	const passPromise = Promise.race([cleanupSettled, deadline.promise]).finally(() => {
		passDone = true;
		for (const timer of deadlineTimers) clearTimeout(timer);
		if (activePassDeadline === passDeadline) activePassDeadline = undefined;
		if (activePass === passState) activePass = undefined;
		// A re-armed pass must drop only its own settled promise; an older
		// deadline-limited pass may finish after a newer one has already started.
		if (keepAlive && cleanupPass === pass && cleanupPromise === completion.promise) cleanupPromise = undefined;
	});
	completion.resolve(passPromise);
	return completion.promise;
}

// CLI-owned main threads handle signals and fatal errors; workers handle exit only.
let inspectorOpened = false;

/** Origin of an EPIPE raised by a process communication channel. */
export type BrokenPipeSource = "ipc-send" | "stdio-write";

/**
 * Classify EPIPE errors from worker IPC and stdio without treating unrelated
 * broken pipes as globally recoverable.
 */
export function classifyBrokenPipe(err: Error): BrokenPipeSource | undefined {
	if (!("code" in err) || err.code !== "EPIPE" || !("syscall" in err)) return undefined;
	if (err.syscall === "send") return "ipc-send";
	if (err.syscall === "write") return "stdio-write";
	return undefined;
}

/** Whether an EPIPE came from an IPC `send()` to an optional worker. */
export function isIpcSendEpipe(err: Error): boolean {
	return classifyBrokenPipe(err) === "ipc-send";
}

/**
 * Whether an uncaught error is Bun's asynchronous `ERR_SOCKET_CLOSED` thrown
 * from inside `node:net` internals with no application frames on the stack.
 *
 * Bun ≥1.4 can fire the close callback of an already-closed `node:net` socket
 * on a fresh stack; the throw bypasses every callsite try/catch and surfaces
 * here as a process-level uncaughtException. Closing an already-closed socket
 * is inherently a no-op — the socket owner's own `error`/`close` handlers
 * still drive recovery — so tearing the session down for it is pure loss.
 * Only frameless internal stacks qualify: an `ERR_SOCKET_CLOSED` raised
 * through application code keeps the fatal path.
 */
export function isInternalSocketClosedError(err: unknown): boolean {
	if (!(err instanceof Error) || !("code" in err) || err.code !== "ERR_SOCKET_CLOSED") return false;
	const frames = (err.stack ?? "").split("\n").slice(1);
	if (frames.length === 0) return false;
	let hasNetFrame = false;
	const internal = frames.every(frame => {
		const trimmed = frame.trim();
		if (trimmed === "" || trimmed === "at unknown" || trimmed === "at native") return true;
		if (!/\(node:[^)]*\)$/.test(trimmed) && !trimmed.startsWith("at node:")) return false;
		hasNetFrame ||= trimmed.includes("node:net:");
		return true;
	});
	return internal && hasNetFrame;
}

/**
 * Detect Bun's advanced-serialization (structured-clone) IPC decode failure.
 *
 * When a worker subprocess spawned with `serialization: "advanced"` sends a
 * malformed or truncated frame, Bun raises the decode failure as a
 * process-level `uncaughtException` in the *parent* rather than routing it to
 * the channel's `ipc()` callback (oven-sh/bun#37287). The error is a bare
 * `TypeError: Unable to deserialize data.` whose only own property is `message`
 * — it carries no `code`, no `syscall`, and no `stack`. Matching all four traits
 * keeps unrelated application `TypeError`s (which always carry a populated
 * multi-frame stack) on the fatal path, so a genuine bug is never silently
 * swallowed.
 *
 * Every advanced-serialization channel in this process is an optional worker
 * subsystem (TTS, STT, tiny-title, mnemopi embeddings, JS eval), so one
 * worker's bad frame must fault only that worker — via its own `onExit`/error
 * path — never tear down the whole session. Callers log-and-continue instead of
 * taking the fatal path. Mirrors {@link classifyBrokenPipe} for the send side
 * (#2997, #9158).
 */
export function isWorkerIpcDeserializeError(err: unknown): boolean {
	return (
		err instanceof TypeError &&
		err.message === "Unable to deserialize data." &&
		!err.stack &&
		!("code" in err) &&
		!("syscall" in err)
	);
}

/** Recycle callbacks for the active advanced-serialization worker IPC channels. */
const workerIpcFaultHandlers = new Set<(err: Error) => void>();

/**
 * Register a fault/recycle callback for an active advanced-serialization worker
 * IPC channel.
 *
 * Bun surfaces a malformed frame as a process-global `uncaughtException`
 * ({@link isWorkerIpcDeserializeError}) with no way to attribute it to a
 * specific channel, so when one fires every registered handler is invoked to
 * conservatively fault its worker — reject in-flight requests and recycle the
 * subprocess — instead of leaving pending work to await forever. Returns an
 * unregister function; callers MUST unregister when the worker exits.
 */
export function registerWorkerIpcFaultHandler(handler: (err: Error) => void): () => void {
	workerIpcFaultHandlers.add(handler);
	return () => workerIpcFaultHandlers.delete(handler);
}

/** Invoke every registered worker IPC fault handler, isolating handler throws. */
function faultWorkerIpcChannels(err: Error): void {
	for (const handler of workerIpcFaultHandlers) {
		try {
			handler(err);
		} catch (handlerErr) {
			logger.warn("Worker IPC fault handler threw", { err: handlerErr });
		}
	}
}

/**
 * Graceful shutdown driven by `process.stdout`'s own `error` event.
 *
 * A closed stdout consumer (`omp --help | head`, an ACP client dropping the
 * pipe) delivers the broken-pipe write here — attributable to stdout by
 * construction, unlike a process-wide `syscall: "write"` match that a closed
 * subprocess stdin or socket would also satisfy — so it runs cleanup and exits
 * 0 (Unix `| head` semantics).
 *
 * Only the broken-pipe case is claimed. A non-EPIPE stdout error (a revoked PTY
 * reporting `EIO`) is left for other `error` listeners: the TUI installs its own
 * stdout handler that treats a disconnect as SIGHUP/exit-129, and this listener
 * is installed first on an interactive launch, so forcing a fatal exit here
 * would preempt that established path. Attaching a listener already suppresses
 * Node's default throw, so deferring is a safe no-op when no other listener runs.
 */
function onStdoutDisconnect(err: Error): void {
	if (classifyBrokenPipe(err) !== "stdio-write") return;
	logger.warn("Stdout peer disconnected; shutting down gracefully", { err });
	void runQuit(0, "native", { drainStdout: false });
}

/**
 * Treat a closed stdout consumer as a graceful peer disconnect for the caller's
 * active lifetime. Attaches one shared `process.stdout` `error` listener,
 * ref-counted across registrants (the ACP protocol server, the one-shot CLI
 * entry). The returned callback removes the registration; the listener detaches
 * when the last registrant unregisters.
 */
export function registerStdioDisconnectHandling(): () => void {
	let registered = true;
	if (Bun.isMainThread && stdioDisconnectRegistrations === 0) {
		process.stdout.on("error", onStdoutDisconnect);
	}
	stdioDisconnectRegistrations++;
	return () => {
		if (!registered) return;
		registered = false;
		stdioDisconnectRegistrations--;
		if (Bun.isMainThread && stdioDisconnectRegistrations === 0) {
			process.stdout.removeListener("error", onStdoutDisconnect);
		}
	};
}

/**
 * Fail a process entry whose event loop drains while `work` is still pending.
 *
 * The CLI starts from a floating `runCli()` call because top-level await breaks
 * `--bytecode` builds. When a one-shot command awaits a promise that never
 * settles and holds no live handle, the loop drains and Bun exits 0 without
 * output: an unfinished command reported as success. `beforeExit` fires in
 * that state; explicit exits (`process.exit`, {@link quit},
 * {@link exitProcess}, the signal handlers) never emit it.
 *
 * `beforeExit` alone is not the verdict: on Windows Bun emits it while I/O is
 * still in flight and then keeps running the loop, so a command that goes on
 * to complete must keep its own exit code (#13470). The verdict is taken at
 * `exit` instead, and only when the last `beforeExit` was final: an unref'd
 * timer armed there runs only if the loop turns again, clearing the mark
 * before a later explicit exit. Any later drain emits `beforeExit` again and
 * re-arms it, so other `beforeExit` listeners (LSP shutdown) still run before
 * the process exits 1.
 *
 * `describe` names what was running (e.g. the resolved subcommand) at report
 * time; it must return only a command name, never user arguments.
 */
export function reportUnsettledEntry(work: Promise<unknown>, describe?: () => string | undefined): void {
	let pending = true;
	let drained = false;
	const settled = (): void => {
		pending = false;
	};
	// Observe both outcomes without claiming the rejection: the caller's `.catch` still owns it.
	void work.then(settled, settled);
	process.on("beforeExit", () => {
		if (!pending) return;
		drained = true;
		setTimeout(() => {
			drained = false;
		}, 0).unref();
	});
	process.once("exit", code => {
		if (!pending || !drained) return;
		// A non-zero code is already a failure verdict — an explicit
		// `process.exit(n)` (possibly on the same loop turn as a Windows
		// mid-I/O `beforeExit`, before the clearing timer runs) or an
		// `exitCode` the command set. Overwriting it with 1 and a second
		// "ended before completing" line only obscures the real error.
		if (code !== 0) return;
		const command = describe?.();
		const subject = command ? `\`${APP_NAME} ${command}\`` : "command";
		const message = `${subject} ended before completing: the event loop drained while it was still pending (rerun with PI_DEBUG_STARTUP=1 to see the last phase reached)`;
		try {
			fs.writeSync(2, `${APP_NAME}: ${message}\n`);
		} catch {}
		logger.error(message, { command });
		process.exitCode = 1;
	});
}

// Well-known key marking an error as an *expected* teardown artifact (e.g. a
// browser run-scope abort at normal run end). `Symbol.for` so the marker
// survives duplicate module instances across bundles/realms.
const EXPECTED_CLEANUP = Symbol.for("omp.expectedCleanupError");

/**
 * Mark an error as expected cleanup fallout so the global fatal handlers
 * downgrade it to a log line instead of tearing down the process. Use for
 * abort reasons fired by routine resource teardown (browser run end, tab
 * close) whose rejections may surface on fire-and-forget promises with no
 * consumer. Returns the same error for inline use at the `abort()` callsite.
 */
export function markExpectedCleanupError<T extends object>(reason: T): T {
	Reflect.set(reason, EXPECTED_CLEANUP, true);
	return reason;
}

function hasExpectedCleanupMarker(reason: unknown): boolean {
	let current: unknown = reason;
	for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth++) {
		if (Reflect.get(current, EXPECTED_CLEANUP) === true) return true;
		current = Reflect.get(current, "cause");
	}
	return false;
}

/**
 * Whether `reason` (or any object in its bounded `cause` chain) was explicitly
 * marked via {@link markExpectedCleanupError}. Runtime error names and codes
 * are intentionally insufficient: unmarked `AbortError` and socket failures
 * can originate from application code and must remain fatal when unhandled.
 */
export function isExpectedCleanupError(reason: unknown): boolean {
	return hasExpectedCleanupMarker(reason);
}

/** Interceptors consulted by the global `unhandledRejection` handler before the fatal path. */
const rejectionInterceptors = new Set<(reason: unknown) => boolean>();

function interceptRejection(reason: unknown): boolean {
	for (const interceptor of rejectionInterceptors) {
		try {
			if (interceptor(reason)) return true;
		} catch (interceptorErr) {
			logger.warn("Unhandled-rejection interceptor threw; continuing with fatal path", { err: interceptorErr });
		}
	}
	return false;
}

/**
 * Without the CLI's handlers (SDK embedding), interceptors still need a listener. It exists only while
 * interceptors do, and rethrows what none consumes unless the host listens too, keeping Bun's default.
 */
let embeddedRejectionListener: ((reason: unknown) => void) | undefined;

/**
 * Register an interceptor consulted before an unhandled rejection tears the
 * process down. A consuming interceptor owns reporting and keeps the process alive.
 */
export function interceptUnhandledRejections(interceptor: (reason: unknown) => boolean): () => void {
	rejectionInterceptors.add(interceptor);
	if (!processHandlersInstalled && Bun.isMainThread && !embeddedRejectionListener) {
		const listener = (reason: unknown) => {
			if (interceptRejection(reason) || process.listenerCount("unhandledRejection") > 1) return;
			throw reason;
		};
		embeddedRejectionListener = listener;
		process.on("unhandledRejection", listener);
	}
	return () => {
		rejectionInterceptors.delete(interceptor);
		if (rejectionInterceptors.size === 0) removeEmbeddedRejectionListener();
	};
}

function removeEmbeddedRejectionListener(): void {
	if (!embeddedRejectionListener) return;
	process.off("unhandledRejection", embeddedRejectionListener);
	embeddedRejectionListener = undefined;
}

/**
 * Register a synchronous recovery command to print when the process exits
 * through an uncaught exception, an unhandled rejection, SIGTERM, or SIGHUP.
 *
 * Providers are read once cleanup finishes (or hits its deadline), so they
 * report what teardown left behind: a session it saved or one it dropped.
 */
export function registerFatalRecoveryHint(provider: FatalRecoveryHintProvider): () => void {
	fatalRecoveryHintProviders.add(provider);
	return () => fatalRecoveryHintProviders.delete(provider);
}

function escapeFatalHintText(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, char => {
		const code = char.codePointAt(0) ?? 0;
		return `\\u${code.toString(16).padStart(4, "0")}`;
	});
}

function formatFatalRecoveryHints(providers: Iterable<FatalRecoveryHintProvider>): string {
	const lines: string[] = [];
	const seenCommands = new Set<string>();
	for (const provider of providers) {
		try {
			const hint = provider();
			if (!hint?.command || seenCommands.has(hint.command)) continue;
			seenCommands.add(hint.command);
			lines.push(`  ${escapeFatalHintText(hint.label)}: ${escapeFatalHintText(hint.command)}`);
		} catch (err) {
			logger.warn("Fatal recovery hint provider failed", { err });
		}
	}
	return lines.length > 0 ? `\n[Recovery]\n${lines.join("\n")}\n` : "";
}

function formatFatalError(label: string, err: Error): string {
	const name = err.name || "Error";
	const message = err.message || "(no message)";
	const stack = err.stack || "";
	const stackLines = stack.split("\n").slice(1);
	const formattedStack = stackLines.length > 0 ? `\n${stackLines.join("\n")}` : "";
	return `\n[${label}] ${name}: ${message}${formattedStack}\n`;
}

/**
 * Whether a terminal owner has declared the terminal gone, e.g. the TUI's
 * `#markTerminalDisconnected`. The owner sets this before raising SIGHUP itself,
 * so the signal handlers must not write afterwards: with stdout stalled, fd 2 is
 * a blocking, full pty, and a write there hangs in the kernel before the exit.
 */
let terminalDeclaredDead = false;

/**
 * Record that the terminal is gone, so signal exits stop writing to fd 2.
 *
 * The terminal owner calls this before raising its own disconnect signal. The
 * `EIO` try/catch in {@link writeTerminalReport} covers a descriptor revoked by
 * an outside hangup; it cannot cover a write that blocks on a full pty.
 */
export function declareTerminalDead(): void {
	terminalDeclaredDead = true;
}

/** Whether a terminal owner has already declared the terminal gone. */
export function isTerminalDeclaredDead(): boolean {
	return terminalDeclaredDead;
}

/** Write a final report to stderr once terminal owners have handed the terminal back. */
function writeTerminalReport(output: string): void {
	restoreTerminalStderr();
	// A revoked terminal can make stream writes raise another fatal error. Use
	// the descriptor directly so failure stays synchronous and contained.
	try {
		fs.writeSync(2, output);
	} catch {}
}

let recoveryHintsWritten = false;

/**
 * Print the recovery commands at most once per process. Callers snapshot the
 * providers before cleanup, because a session's own cleanup unregisters its
 * provider, and call this after cleanup, because teardown can still save the
 * session (an unsent draft, an aborted first reply) or drop an empty one.
 */
function writeRecoveryHints(providers: readonly FatalRecoveryHintProvider[], heading = ""): void {
	if (recoveryHintsWritten) return;
	const hints = formatFatalRecoveryHints(providers);
	if (!hints) return;
	recoveryHintsWritten = true;
	writeTerminalReport(`${heading}${hints}`);
}

async function exitAfterFatal(output: string, logMessage: string, err: Error, reason: Reason): Promise<never> {
	const hintProviders = [...fatalRecoveryHintProviders];
	// The forced exit backs up the pass deadline, so it waits while a callback with
	// its own `deadlineMs` holds the pass open; that pass still ends at its deadline.
	const forceExit = (): void => {
		if (activePassDeadline?.extended()) {
			forcedExit = setTimeout(forceExit, CLEANUP_DEADLINE_MS);
			return;
		}
		// The pass has not ended: an `afterOthers` callback it has not started never will, and is told so here.
		activePass?.reportNotStarted();
		writeRecoveryHints(hintProviders);
		exitProcess(1);
	};
	let forcedExit = setTimeout(forceExit, CLEANUP_DEADLINE_MS);
	try {
		// Cleanup callbacks are invoked synchronously before runCleanup returns its
		// completion promise. TUI owners therefore hand the cursor back before the
		// fatal report is written, while slower resource cleanup continues afterward.
		const cleanup = runCleanup(reason);
		writeTerminalReport(output);
		logger.error(logMessage, { err });
		await cleanup;
		writeRecoveryHints(hintProviders);
	} finally {
		clearTimeout(forcedExit);
		exitProcess(1);
	}
}

/** Contain an EPIPE from an optional worker IPC `send()` (#2997, #9158). */
function handleWorkerSendEpipe(err: Error): boolean {
	if (!isIpcSendEpipe(err)) return false;
	logger.warn("Ignoring EPIPE from worker IPC send; optional subsystem will self-recover", { err });
	return true;
}

/**
 * Reports a caught top-level failure after terminal owners restore their display, then exits.
 */
export async function fatal(error: unknown): Promise<never> {
	const err = toError(error);
	const report = `${Bun.inspect(error, { colors: process.stderr.isTTY === true })}\n`;
	if (!Bun.isMainThread) {
		process.stderr.write(`${report}${formatFatalRecoveryHints(fatalRecoveryHintProviders)}`);
		// An explicit exit alone leaves the parent only `close` with code 1; this reaches its `error` listeners.
		reportError(err);
		process.exit(1);
	}
	return exitAfterFatal(report, "Fatal error", err, Reason.UNHANDLED_REJECTION);
}

// Exit-time cleanup is safe in any host: it neither delays nor triggers an exit. Signal and fatal
// handlers change the process lifecycle, so only {@link installProcessHandlers} adds them.
process.on("exit", () => {
	void runCleanup(Reason.EXIT); // fire and forget (exit imminent)
	// Nothing asynchronous runs past this handler: an `afterOthers` callback that has not started never will, nor
	// an `exitOnly` one a running keep-alive pass left to the exit pass it reserved.
	activePass?.reportNotStarted(Reason.EXIT);
});

let processHandlersInstalled = false;

/**
 * Exit through a termination signal: clean up, print the recovery hints, exit.
 *
 * The hint write is skipped once a terminal owner declared the terminal dead
 * ({@link declareTerminalDead}): a stalled stdout leaves fd 2 a full, blocking
 * pty, so the write would hang the process before the exit below. A repeated
 * signal joins the same cleanup and the hints still print once.
 */
async function exitAfterSignal(reason: Reason, heading: string, exitCode: number): Promise<never> {
	const hintProviders = [...fatalRecoveryHintProviders];
	await runCleanup(reason);
	if (!terminalDeclaredDead) writeRecoveryHints(hintProviders, heading);
	exitProcess(exitCode);
}

/** Installs OMP's process-wide signal and fatal handlers for a CLI-owned process. */
export function installProcessHandlers(): void {
	if (processHandlersInstalled) return;
	processHandlersInstalled = true;
	removeEmbeddedRejectionListener();
	// Workers report failures through their own error listeners to the parent.
	if (!Bun.isMainThread) return;

	process
		.on("SIGINT", async () => {
			await runCleanup(Reason.SIGINT);
			exitProcess(130); // 128 + SIGINT (2)
		})
		.on("SIGUSR1", async () => {
			if (inspectorOpened) return;
			inspectorOpened = true;
			// Signal-only boundary: successful startup never constructs inspector.
			const { default: inspector } = await import("node:inspector");
			inspector.open(undefined, undefined, false);
			const url = inspector.url();
			process.stderr.write(`Inspector opened: ${url}\n`);
		})
		.on("uncaughtException", async thrown => {
			// Expected cleanup is safe globally; unrelated synchronous errors stay fatal.
			if (hasExpectedCleanupMarker(thrown)) {
				logger.warn("Ignoring expected cleanup exception", { err: thrown });
				return;
			}
			const err = toError(thrown);
			// A worker IPC `send()` race can surface through either global error event;
			// contain it in both. Stdout write disconnects are attributed to stdout by
			// registerStdioDisconnectHandling's `error` listener, not classified here.
			if (handleWorkerSendEpipe(err)) return;
			// A malformed advanced-serialization frame from a worker subprocess
			// surfaces here as a process-level uncaughtException (oven-sh/bun#37287)
			// rather than in the channel's ipc() callback, and Bun gives no way to
			// tell which channel produced it. Contain it to the worker layer: keep
			// the session alive and conservatively fault every active advanced-IPC
			// worker so its owning client rejects in-flight requests and recycles
			// the subprocess — a worker that sent a bad frame but stays alive would
			// otherwise never fire onExit and leave callers awaiting forever.
			// See the analogous worker IPC containment in handleBrokenPipe (#9158, #2997).
			if (isWorkerIpcDeserializeError(err)) {
				logger.warn("Malformed worker IPC frame; faulting active worker subsystems", { err });
				faultWorkerIpcChannels(err);
				return;
			}
			if (isInternalSocketClosedError(err)) {
				logger.warn("Ignoring async ERR_SOCKET_CLOSED from node:net internals; socket owner recovers itself", {
					err,
				});
				return;
			}
			await exitAfterFatal(
				formatFatalError("Uncaught Exception", err),
				"Uncaught exception",
				err,
				Reason.UNCAUGHT_EXCEPTION,
			);
		})
		.on("unhandledRejection", async reason => {
			const err = toError(reason);
			if (handleWorkerSendEpipe(err)) return;
			if (isExpectedCleanupError(reason)) {
				logger.warn("Ignoring expected cleanup rejection", { err });
				return;
			}
			if (interceptRejection(reason)) return;
			await exitAfterFatal(
				formatFatalError("Unhandled Rejection", err),
				"Unhandled rejection",
				err,
				Reason.UNHANDLED_REJECTION,
			);
		})
		.on("SIGTERM", async () => {
			// A stopped session otherwise leaves its last frame above the shell prompt,
			// which reads as a crash.
			await exitAfterSignal(Reason.SIGTERM, "\n[Stopped by SIGTERM]", 143); // 128 + SIGTERM (15)
		})
		.on("SIGHUP", async () => {
			// Same report as SIGTERM: a runtime that stops the program with a hangup
			// keeps its screen, so the resume command survives the death.
			await exitAfterSignal(Reason.SIGHUP, "\n[Stopped by SIGHUP]", 129); // 128 + SIGHUP (1)
		});
}

/** Controls when a registered cleanup callback participates in cleanup passes. */
export interface CleanupRegistrationOptions {
	/**
	 * Run only on a real exit, never during a manual keep-alive cleanup.
	 * The registration remains armed when a keep-alive pass skips it.
	 */
	exitOnly?: boolean;
	/**
	 * How long a pass waits for this callback once it starts, when that is
	 * longer than what is left of the default 10 s cleanup deadline. It extends
	 * the pass only while the callback is still pending: one that settles early
	 * ends its hold at once. An `afterOthers` callback starts late, so its bound
	 * counts from its own start, and can run past the 10 s deadline when another
	 * callback's `deadlineMs` held the pass open that long.
	 *
	 * This also lengthens the kernel's shutdown deadline, so it is the one thing
	 * that can hold a stop open past a supervisor's cutoff. The longest in this
	 * tree is the OAuth refresher's 125 s drain, which arms the kernel at about
	 * 135 s; a supervisor that reaches for SIGKILL at 60 s (systemd's
	 * `TimeoutStopSec`, the CLI restart's own wait) therefore kills a process
	 * draining a refresh. The {@link SHUTDOWN_WATCHDOG_MAX_MS} cap bounds a
	 * chain of holds, not one hold: an operator setting a stop cutoff must size
	 * it against the longest `deadlineMs` registered, not against the 10 s
	 * default. Register a `deadlineMs` longer than that cutoff only for work
	 * whose loss is worse than the kill.
	 */
	deadlineMs?: number;
	/**
	 * With `deadlineMs`: a line printed to stderr, with the remaining wait
	 * appended, if exit is still waiting on this callback once every other
	 * callback has finished (a terminal owner has then released the screen), or
	 * at the default 10 s deadline when another callback is still running.
	 * `afterOthers` callbacks do not count: they wait for this one. Nothing is
	 * printed when the callback finishes first.
	 */
	waitMessage?: string;
	/**
	 * Start this callback only once every other callback of the same pass has
	 * settled, resolved or rejected, late registrations included, still bounded
	 * by the pass's deadline: a callback that releases what the others would
	 * have released (a lease the session's own teardown gives back), so it finds
	 * only what they left. A pass that ends at its deadline before the others
	 * settle does not start it. Without a `deadlineMs` of its own it gets no time
	 * past the 10 s deadline: when another callback's `deadlineMs` held the pass
	 * open past it, it starts once that callback settles and the pass ends at
	 * once. With a `deadlineMs` of its own, the pass waits for it that long after
	 * the others settle. `afterOthers` callbacks start together.
	 */
	afterOthers?: boolean;
	/**
	 * With `afterOthers`: called, synchronously and once, when a pass that would have run this callback, or
	 * that it joined by registering while the pass ran, ends before the callback started: at the pass's
	 * deadline, at a fatal error's forced exit, or in the `exit` event of a bare `process.exit`. What it would
	 * have given back is then still held, and this is where its owner says so (a lease row it leaves, named).
	 * With `exitOnly` it is called too when a bare `process.exit` comes while a keep-alive {@link cleanup} runs,
	 * which leaves the callback to an exit pass after it that then never runs; the reason is then `EXIT`. A
	 * keep-alive pass skips such a callback and never counts it as started, also once its other callbacks have
	 * settled and its `afterOthers` callbacks have started. An exit pass that joins a keep-alive pass (a signal, an
	 * {@link exitAfterCleanup}) keeps that pass's deadline: a callback it has not started by then is told at that
	 * deadline, inside the kernel's bound.
	 * At the deadline it runs before the pass reports its deadline; an error it throws is dropped.
	 */
	onNotStarted?: (reason: Reason) => void;
}

/**
 * Registers a cleanup callback for manual passes and, when installed, process shutdown.
 *
 * Registrations persist across keep-alive {@link cleanup} passes and run at
 * most once per pass. Set `exitOnly` for resources the continuing process still
 * holds (open databases, cached handles): keep-alive passes skip the callback
 * without consuming its registration, while the eventual real exit runs it.
 *
 * A callback registered during a running keep-alive pass joins future passes;
 * normal callbacks also run immediately for the current pass. Registrations
 * made during a real exit run immediately.
 *
 * An `afterOthers` callback starts once the others of its pass have settled
 * and gets no time past the pass's 10 s deadline unless it has a `deadlineMs`
 * of its own: one that must finish after a peer's own `deadlineMs` held the
 * pass open that long (a release at exit) sets its bound.
 *
 * Returns a function that permanently cancels the registration.
 */
export function register(
	id: string,
	callback: (reason: Reason) => void | Promise<void>,
	options: CleanupRegistrationOptions = {},
): () => void {
	const registration: CleanupRegistration = {
		id,
		callback,
		exitOnly: options.exitOnly ?? false,
		deadlineMs: options.deadlineMs,
		waitMessage: options.waitMessage,
		afterOthers: options.afterOthers ?? false,
		onNotStarted: options.onNotStarted,
		cancelled: false,
		lastPass: 0,
	};
	const cancel = (): void => {
		registration.cancelled = true;
		const index = callbackList.indexOf(registration);
		if (index >= 0) callbackList.splice(index, 1);
	};
	const invokeLate = (reason: Reason, keepAlive: boolean): void => {
		const recordFailure = (reason: unknown): void => recordCleanupDiagnostic({ kind: "failure", reason, id });
		try {
			const pass = cleanupPass;
			// The hold opens before the callback runs, and only if it will run: a late callback's own
			// synchronous work then spends its allowance, not the bound the pass had before it joined.
			// An `afterOthers` callback's allowance counts from its own start, so its hold opens there.
			const run = (): Promise<void> | void => {
				const bind =
					registration.deadlineMs !== undefined && willInvoke(registration, keepAlive, pass)
						? activePassDeadline?.openHold(registration.deadlineMs, registration.waitMessage)
						: undefined;
				try {
					const started = invokeCleanup(registration, reason, keepAlive, pass);
					bind?.(started);
					return started;
				} catch (error) {
					bind?.();
					throw error;
				}
			};
			// An `afterOthers` callback registered while a pass runs waits for that pass's others too,
			// and does not start once the pass has ended. Until it starts, that pass names it where it ends
			// or the process exits first (see ActiveCleanupPass.reportNotStarted).
			const othersSettled = registration.afterOthers ? activeOthersSettled : undefined;
			const waitingIn = othersSettled ? activePass : undefined;
			waitingIn?.lateLast.add(registration);
			const pending = othersSettled
				? othersSettled.then(() => {
						if (cleanupPass !== pass || cleanupStage !== "running") return undefined;
						waitingIn?.lateLast.delete(registration);
						return run();
					})
				: run();
			if (!pending) return;
			const tracked = pending.catch(recordFailure);
			// Join the active pass so cleanup()/signal exits await it; after a
			// completed exit pass there is nothing left to join.
			activeLatePromises?.push(tracked);
			if (!registration.afterOthers) activeLateOthers?.push(tracked);
		} catch (error) {
			recordFailure(error);
		}
	};

	if (cleanupStage === "idle") {
		callbackList.push(registration);
		return cancel;
	}

	const reason = activeCleanupReason ?? Reason.MANUAL;
	if (cleanupStage === "running" && activeCleanupKeepAlive) {
		// The current pass already snapshotted its callbacks. Keep the new owner
		// registered for future passes; normal callbacks also join this pass now.
		callbackList.push(registration);
		if (!registration.exitOnly) invokeLate(reason, true);
		return cancel;
	}

	// A real exit is running or complete. There is no later pass to arm for, so
	// invoke every late registration now, including exit-only callbacks.
	invokeLate(reason, false);
	return cancel;
}

/**
 * Runs all cleanup callbacks without exiting, then re-arms the system so
 * resources opened afterwards are still cleaned at the eventual real exit.
 * If shutdown joins this pass, callers also wait for the exit callbacks to finish.
 * Use this in workers or when you need to clean up but continue execution.
 */
export function cleanup(): Promise<void> {
	// A callback already running in this pass cannot wait for its own completion.
	if (invokingCleanupCallback) return Promise.resolve();
	return runCleanup(Reason.MANUAL, true).then(() => shutdownCleanup);
}

/** Whether exit cleanup owns shutdown, including a handoff it reserved during manual cleanup. */
export function isShutdownRequested(): boolean {
	return shutdownCleanup !== undefined;
}

/** Controls how manual process shutdown handles terminal output. */
export interface QuitOptions {
	/** Wait for buffered stdout before exiting; disable after the terminal has disconnected. */
	drainStdout?: boolean;
}

/**
 * Waits (bounded) for buffered stdout to reach the terminal. Used before
 * process exit and before an exec-replace, where unflushed output would be
 * lost with the process image.
 */
export async function drainStdout(): Promise<void> {
	if (process.stdout.writableLength === 0) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	process.stdout.once("drain", resolve);
	await Promise.race([promise, Bun.sleep(5000)]);
}

/** Whether an extension load currently guards the process exit primitive. */
export function isProcessExitGuarded(): boolean {
	return typeof Reflect.get(process.exit, NATIVE_PROCESS_EXIT) === "function";
}

async function runQuit(code: number, exitMode: "guarded" | "native", options: QuitOptions = {}): Promise<void> {
	if (!Bun.isMainThread) {
		await runCleanup(Reason.MANUAL);
		return; // Workers: cleanup done, let worker exit naturally
	}

	// Let the guard refuse a quit before it can claim shutdown or arm the kernel alarm.
	if (exitMode === "guarded" && isProcessExitGuarded()) return process.exit(code);

	try {
		await runCleanup(Reason.MANUAL);
		if (options.drainStdout !== false) await drainStdout();
		if (exitMode === "guarded" && !isProcessExitGuarded()) return process.exit(code);
	} catch {
		// An accepted quit must still exit if cleanup or the exit primitive throws.
	}
	// A guard installed while the accepted quit was waiting cannot leave the watchdog behind.
	return exitProcess(code);
}

/**
 * Runs all cleanup callbacks and exits through the current `process.exit`.
 *
 * In main thread: waits for stdout drain unless disabled, then calls `process.exit()`.
 * A guarded request is rejected before cleanup starts.
 * In workers: runs cleanup only (process.exit would kill entire process).
 */
export function quit(code: number = 0, options: QuitOptions = {}): Promise<void> {
	return runQuit(code, "guarded", options);
}

/** Controls how {@link exitAfterCleanup} ends the process once the cleanup has run. */
export interface ExitAfterCleanupOptions extends QuitOptions {
	/**
	 * `"guarded"` (the default) ends through the current `process.exit`. `"native"` ends through {@link exitProcess},
	 * past a temporary process-exit guard (the extension-load guard, #11789), as the signal handlers do after their
	 * cleanup: for a host-owned exit that can run while such a guard is open, such as the startup composer's keys.
	 */
	exit?: "guarded" | "native";
}

/**
 * Runs all cleanup callbacks, then exits with `code`, as {@link quit} does, for a caller that must not go on: it does
 * not return. Use it instead of `process.exit` or {@link exitProcess} wherever an asynchronous cleanup callback must
 * finish before the process ends (a SQL session store's lease release): `process.exit` starts the callbacks without
 * waiting for them, and {@link exitProcess} runs none. For the main thread; in a worker it ends the process, as
 * `process.exit` does there.
 */
export async function exitAfterCleanup(code: number, options: ExitAfterCleanupOptions = {}): Promise<never> {
	// On the main thread runQuit ends the process; in a worker it returns after the cleanup.
	await runQuit(code, options.exit ?? "guarded", options);
	return process.exit(code);
}
