/**
 * Cleanup and postmortem handler utilities.
 *
 * This module provides a system for registering and running cleanup callbacks
 * in response to process exit, signals, or fatal exceptions. It is intended to
 * allow reliably releasing resources or shutting down subprocesses, files, sockets, etc.
 */

import { consumeObserverRejection } from "./listener-failures";
import * as fs from "node:fs";
import { APP_NAME } from "./dirs";
import * as logger from "./logger";
import { isTerminalOutputGuarded, releaseTerminalOutput } from "./terminal-output-guard";
import { toError } from "./type-guards";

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
	/** Told when an exit ends before this `afterOthers` callback started; see {@link CleanupRegistrationOptions.onNotStarted}. */
	onNotStarted: ((reason: Reason) => void) | undefined;
	cancelled: boolean;
	lastPass: number;
}

/** The deadline of one cleanup pass, which callbacks with their own `deadlineMs` hold open. */
interface CleanupPassDeadline {
	/**
	 * Keep the pass open until `pending` settles, for at most `deadlineMs`. A
	 * `waitMessage` is printed to stderr if the pass is still waiting on it once
	 * every other callback has finished.
	 */
	extend(pending: Promise<unknown>, deadlineMs: number, waitMessage?: string): void;
	/** Whether a callback with its own deadline still holds the pass open. */
	extended(): boolean;
}

/**
 * The `afterOthers` callbacks of one cleanup pass that have not started, and how the pass tells their owners that
 * they never will (see {@link CleanupRegistrationOptions.onNotStarted}).
 */
interface CleanupPassNotStarted {
	/** The `afterOthers` callbacks registered while the pass runs that have not started yet. */
	readonly lateLast: Set<CleanupRegistration>;
	/**
	 * An exit (a signal, a fatal error, {@link exitAfterCleanup}) joined this keep-alive pass: it ends the process once
	 * the pass ends, and no pass runs the `exitOnly` callbacks this one skips. They are told when the pass ends.
	 */
	joinExit(reason: Reason): void;
	/**
	 * Tell each `afterOthers` callback of this pass that has not started, and that the pass would have run, that it
	 * never will (its `onNotStarted`), once each. `exitReason` says the process exits past this call, and why: a
	 * keep-alive pass skips its `exitOnly` callbacks, registered before it or while it runs, and no exit pass runs
	 * them, so they are told too, with that reason.
	 */
	report(exitReason?: Reason): void;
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
// Settles once every callback of the running pass that is not `afterOthers` has settled, late ones included.
let activeOthersSettled: Promise<void> | undefined;
// Deadline of the running pass, so callbacks invoked late can extend it too.
let activePassDeadline: CleanupPassDeadline | undefined;
// The not-started bookkeeping of the newest pass; see CleanupPassNotStarted.
let activeNotStarted: CleanupPassNotStarted | undefined;
// Registrations told at an exit that they never start: the process ends, so a later pass does not tell them again.
const toldAtExit = new WeakSet<CleanupRegistration>();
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
 * is preferred unless the host requests `emitExitEvent` to run synchronous exit
 * hooks (including terminal restoration). The other primitive and finally
 * `SIGKILL` are fallbacks if the preferred one cannot terminate the process.
 *
 * Buffered log records are written first: `reallyExit` skips the `exit` event
 * the logger otherwise flushes on, which would drop the last batch on every
 * signal and fatal exit.
 */
export function exitProcess(code: number, options?: { emitExitEvent: boolean }): never {
	logger.flush();
	const reallyExit = nativeHardExit(typeof process.reallyExit === "function" ? process.reallyExit : undefined);
	const exit = nativeHardExit(process.exit as HardExitFn);
	if (reallyExit) process.reallyExit = reallyExit as typeof process.reallyExit;
	if (exit) process.exit = exit as typeof process.exit;
	try {
		(options?.emitExitEvent ? exit : reallyExit)?.call(process, code);
	} catch {}
	try {
		(options?.emitExitEvent ? reallyExit : exit)?.call(process, code);
	} catch {}
	try {
		process.kill(process.pid, "SIGKILL");
	} catch {}
	throw new Error(`exitProcess(${code}) failed to terminate the process`);
}
let cleanupPromise: Promise<void> | undefined;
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

/** Whether pass `pass` invokes `registration`: a keep-alive pass skips an `exitOnly` callback, and none runs one twice. */
function willInvoke(registration: CleanupRegistration, keepAlive: boolean, pass: number): boolean {
	return !registration.cancelled && registration.lastPass !== pass && !(registration.exitOnly && keepAlive);
}

function invokeCleanup(
	registration: CleanupRegistration,
	reason: Reason,
	keepAlive: boolean,
	pass: number,
): Promise<void> | void {
	if (!willInvoke(registration, keepAlive, pass)) return;
	registration.lastPass = pass;
	return registration.callback(reason);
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
	switch (cleanupStage) {
		case "idle":
			cleanupStage = "running";
			break;
		case "running":
			// An exit that joins a keep-alive pass ends the process once that pass ends: the pass's skipped `exitOnly`
			// callbacks are then told that no pass runs them.
			if (!keepAlive && activeCleanupKeepAlive) activeNotStarted?.joinExit(reason);
			return cleanupPromise ?? Promise.resolve();
		case "complete":
			return Promise.resolve();
	}

	const pass = ++cleanupPass;
	activeCleanupReason = reason;
	activeCleanupKeepAlive = keepAlive;
	const late: Promise<void>[] = [];
	const lateOthers: Promise<void>[] = [];
	activeLatePromises = late;
	activeLateOthers = lateOthers;
	const settle = (): void => {
		if (activeLatePromises === late) activeLatePromises = undefined;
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
	};

	// The pass ends once every callback settles, or at the deadline: CLEANUP_DEADLINE_MS,
	// held open while a callback with a longer `deadlineMs` is still pending.
	const deadline = Promise.withResolvers<void>();
	const deadlineTimers: NodeJS.Timeout[] = [];
	let baseDeadlineElapsed = false;
	let openExtensions = 0;
	let passDone = false;
	// The reason of an exit that joined this keep-alive pass (see CleanupPassNotStarted.joinExit).
	let joinedExit: Reason | undefined;
	const expireIfDue = (): void => {
		if (passDone || !baseDeadlineElapsed || openExtensions > 0) return;
		passDone = true;
		// An `afterOthers` callback the deadline kept from starting is told so, before the exit goes on. A keep-alive
		// pass no exit joined ends here with the process still running: a later pass runs that callback.
		if (!keepAlive || joinedExit !== undefined) notStarted.report(joinedExit);
		logger.error("Cleanup deadline exceeded; proceeding with exit", { reason });
		settle();
		deadline.resolve();
	};
	// Holds that still keep the pass open and have a message for the user. The
	// message is printed once the pass waits on nothing else, so a terminal owner
	// has already released the screen and the user sees why exit is slow.
	const announced: { message: string; until: number; open: () => boolean }[] = [];
	let othersSettled = false;
	const announce = (): void => {
		if (passDone || !othersSettled || terminalDeclaredDead) return;
		for (const hold of announced.splice(0)) {
			if (!hold.open()) continue;
			const seconds = Math.max(1, Math.ceil((hold.until - Date.now()) / 1000));
			try {
				fs.writeSync(2, `${hold.message} (up to ${seconds} s)…\n`);
			} catch {}
		}
	};
	const passDeadline: CleanupPassDeadline = {
		extend(pending, deadlineMs, waitMessage) {
			if (passDone || deadlineMs <= 0) return;
			openExtensions++;
			let open = true;
			const close = (): void => {
				if (!open) return;
				open = false;
				openExtensions--;
				// Check on a later macrotask: when this was the last pending callback, the
				// pass completes first and no deadline is reported.
				deadlineTimers.push(setTimeout(expireIfDue, 0));
			};
			deadlineTimers.push(setTimeout(close, deadlineMs));
			pending.then(close, close);
			if (waitMessage !== undefined) {
				announced.push({ message: waitMessage, until: Date.now() + deadlineMs, open: () => open });
				// On a later macrotask, so a callback that is already done closes first.
				if (othersSettled) deadlineTimers.push(setTimeout(announce, 0));
			}
		},
		extended: () => !passDone && openExtensions > 0,
	};
	activePassDeadline = passDeadline;

	// Snapshot the pass. Registrations added while a keep-alive cleanup runs are
	// invoked by register() when appropriate and remain active for later passes.
	const snapshot = callbackList.toReversed();
	const invoke = (registration: CleanupRegistration): Promise<void> =>
		Promise.try(() => {
			const pending = invokeCleanup(registration, reason, keepAlive, pass);
			if (pending && registration.deadlineMs !== undefined) {
				passDeadline.extend(pending, registration.deadlineMs, registration.waitMessage);
			}
			return pending;
		});
	const others = snapshot.filter(registration => !registration.afterOthers);
	const lastOnes = snapshot.filter(registration => registration.afterOthers);
	// `afterOthers` callbacks start once every other callback of this pass has
	// settled, late ones included, and not at all once the pass has ended. The
	// promise is published before the others run, so an `afterOthers` callback
	// one of them registers waits for them too.
	const nonLast = Promise.withResolvers<void>();
	activeOthersSettled = nonLast.promise;
	const lastStarted = new Set<CleanupRegistration>();
	const told = new Set<CleanupRegistration>();
	const notStarted: CleanupPassNotStarted = {
		lateLast: new Set(),
		joinExit(exitReason) {
			joinedExit ??= exitReason;
		},
		report(exitReason) {
			// What such a callback would have given back (a lease row) is then named, not left behind in silence.
			const exiting = !keepAlive || exitReason !== undefined;
			const exitOnes =
				keepAlive && exitReason !== undefined
					? callbackList.filter(registration => registration.afterOthers && registration.exitOnly)
					: [];
			for (const registration of new Set([...lastOnes, ...notStarted.lateLast, ...exitOnes])) {
				const leftToExit = exitReason !== undefined && registration.exitOnly;
				if (
					lastStarted.has(registration) ||
					told.has(registration) ||
					(exiting && toldAtExit.has(registration)) ||
					!willInvoke(registration, keepAlive && !leftToExit, pass)
				) {
					continue;
				}
				told.add(registration);
				if (exiting) toldAtExit.add(registration);
				try {
					// The exit's reason where one ends the process past this pass: the pass's own reason is a keep-alive
					// cleanup's where an exit joined one.
					registration.onNotStarted?.(exitReason ?? reason);
				} catch {
					// A report that fails cannot replace the pass's outcome.
				}
			}
		},
	};
	activeNotStarted = notStarted;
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
			// while the pass still runs, or that joined it, names it.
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

	const cleanupSettled = Promise.allSettled(promises).then(async results => {
		for (const result of results) {
			if (result.status === "rejected") {
				const err = toError(result.reason);
				logger.error("Cleanup callback failed", { err, stack: err.stack });
			}
		}
		// Join callbacks registered while this pass ran (already error-caught);
		// each batch may register more. The deadline race still bounds the pass.
		while (late.length > 0) await Promise.allSettled(late.splice(0));
		settle();
	});
	deadlineTimers.push(
		setTimeout(() => {
			baseDeadlineElapsed = true;
			// The pass no longer waits on the other callbacks, so a hold still open is
			// what exit waits on; terminal owners released the screen synchronously.
			othersSettled = true;
			announce();
			expireIfDue();
		}, CLEANUP_DEADLINE_MS),
	);
	const passPromise = Promise.race([cleanupSettled, deadline.promise]).finally(() => {
		passDone = true;
		for (const timer of deadlineTimers) clearTimeout(timer);
		if (activePassDeadline === passDeadline) activePassDeadline = undefined;
		// An exit joined this keep-alive pass and goes on now: no pass runs what this one skipped.
		if (joinedExit !== undefined) notStarted.report(joinedExit);
		// A re-armed pass must drop only its own settled promise; an older
		// deadline-limited pass may finish after a newer one has already started.
		if (keepAlive && cleanupPass === pass && cleanupPromise === passPromise) cleanupPromise = undefined;
	});
	cleanupPromise = passPromise;
	return cleanupPromise;
}

// CLI-owned main threads handle signals and fatal errors; workers handle exit only.
let inspectorOpened = false;
let debugSignalHandler: (() => Promise<void>) | undefined;

/**
 * Set what SIGUSR2 runs on a CLI-owned main thread (out-of-band debug actions such as
 * `omp debug`); `undefined` clears it. A rejection is logged, never fatal.
 */
export function setDebugSignalHandler(handler: (() => Promise<void>) | undefined): void {
	debugSignalHandler = handler;
}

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
let embeddedRejectionListener: ((reason: unknown, promise: Promise<unknown>) => void) | undefined;

/**
 * Register an interceptor consulted before an unhandled rejection tears the
 * process down. A consuming interceptor owns reporting and keeps the process alive.
 */
export function interceptUnhandledRejections(interceptor: (reason: unknown) => boolean): () => void {
	rejectionInterceptors.add(interceptor);
	if (!processHandlersInstalled && Bun.isMainThread && !embeddedRejectionListener) {
		const listener = (reason: unknown, promise: Promise<unknown>) => {
			if (consumeObserverRejection(promise, reason)) return;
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

/** The terminal gets one cause line; the log retains the original multiline message and full stack. */
function formatTerminalFatalError(label: string, err: Error, logFile: string): string {
	const name = escapeFatalHintText(err.name || "Error");
	const firstLine = String(err.message || "").split(/[\r\n\u2028\u2029]/u, 1)[0] || "(no message)";
	const message = firstLine.length > 240 ? `${firstLine.slice(0, 239)}…` : firstLine;
	return `\n[${label}] ${name}: ${escapeFatalHintText(message)}\nDetails: ${escapeFatalHintText(logFile)}\n`;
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
	if (terminalDeclaredDead) return;
	releaseTerminalOutput();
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

async function exitAfterFatal(
	label: string,
	logMessage: string,
	err: Error,
	reason: Reason,
	detailedReport?: () => string,
): Promise<never> {
	const hintProviders = [...fatalRecoveryHintProviders];
	// Persist the cause even when teardown hangs. Terminal output, unlike the log,
	// must wait for an asynchronous owner to close its surface and restore echo.
	logger.error(logMessage, { err });
	// Capture the actual file that received the stack (including a rotation suffix).
	// A pipe or redirected stderr retains the detailed report for its consumer.
	const interactive =
		process.stdin.isTTY && process.stdout.isTTY && (isTerminalOutputGuarded("stderr") || process.stderr.isTTY);
	const file = interactive ? logger.currentLogFile() : undefined;
	const output = file
		? formatTerminalFatalError(label, err, file)
		: (detailedReport?.() ?? formatFatalError(label, err));
	function reportAndExit(): never {
		writeTerminalReport(output);
		writeRecoveryHints(hintProviders);
		return exitProcess(1);
	}
	// The forced exit backs up the pass deadline, so it waits while a callback with
	// its own `deadlineMs` holds the pass open; that pass still ends at its deadline.
	const forceExit = (): void => {
		if (activePassDeadline?.extended()) {
			forcedExit = setTimeout(forceExit, CLEANUP_DEADLINE_MS);
			return;
		}
		// The pass has not ended: an `afterOthers` callback it has not started never will, and is told so here.
		activeNotStarted?.report(reason);
		reportAndExit();
	};
	let forcedExit = setTimeout(forceExit, CLEANUP_DEADLINE_MS);
	try {
		await runCleanup(reason);
	} finally {
		clearTimeout(forcedExit);
		reportAndExit();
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
	const report = (): string => `${Bun.inspect(error, { colors: process.stderr.isTTY === true })}\n`;
	if (!Bun.isMainThread) {
		process.stderr.write(`${report()}${formatFatalRecoveryHints(fatalRecoveryHintProviders)}`);
		// An explicit exit alone leaves the parent only `close` with code 1; this reaches its `error` listeners.
		reportError(err);
		process.exit(1);
	}
	return exitAfterFatal("Fatal Error", "Fatal error", err, Reason.UNHANDLED_REJECTION, report);
}

// Exit-time cleanup is safe in any host: it neither delays nor triggers an exit. Signal and fatal
// handlers change the process lifecycle, so only {@link installProcessHandlers} adds them.
process.on("exit", () => {
	void runCleanup(Reason.EXIT); // fire and forget (exit imminent)
	// Nothing asynchronous runs past this handler: an `afterOthers` callback that has not started never will, nor an
	// `exitOnly` one that a running keep-alive pass skips.
	activeNotStarted?.report(Reason.EXIT);
});

let processHandlersInstalled = false;
/** Set by {@link exitCleanlyOnStopSignals}: SIGINT/SIGTERM exit 0 after cleanup. */
let stopSignalsAreRequests = false;

/**
 * For a long-running service, SIGINT and SIGTERM are how a supervisor asks it to stop
 * (a restart, `systemctl stop`, `docker stop`), not a failure: after the usual cleanup
 * pass the process exits 0 instead of 128 + the signal number. SIGHUP keeps its code.
 */
export function exitCleanlyOnStopSignals(): void {
	stopSignalsAreRequests = true;
}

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
			exitProcess(stopSignalsAreRequests ? 0 : 130); // 128 + SIGINT (2)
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
		.on("SIGUSR2", () => {
			const handler = debugSignalHandler;
			if (!handler) {
				logger.warn("SIGUSR2 received but no debug signal handler is registered");
				return;
			}
			handler().catch(err => logger.error("Debug signal handler failed", { err }));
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
			await exitAfterFatal("Uncaught Exception", "Uncaught exception", err, Reason.UNCAUGHT_EXCEPTION);
		})
		.on("unhandledRejection", async (reason, promise) => {
			if (consumeObserverRejection(promise, reason)) return;
			const err = toError(reason);
			if (handleWorkerSendEpipe(err)) return;
			if (isExpectedCleanupError(reason)) {
				logger.warn("Ignoring expected cleanup rejection", { err });
				return;
			}
			if (interceptRejection(reason)) return;
			await exitAfterFatal("Unhandled Rejection", "Unhandled rejection", err, Reason.UNHANDLED_REJECTION);
		})
		.on("SIGTERM", async () => {
			// A stopped session otherwise leaves its last frame above the shell prompt,
			// which reads as a crash.
			await exitAfterSignal(Reason.SIGTERM, "\n[Stopped by SIGTERM]", stopSignalsAreRequests ? 0 : 143); // 128 + SIGTERM (15)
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
	 * With `afterOthers`: called, synchronously and once, when the process exits before this callback started, so
	 * what it would have given back is still held and its owner says so (a lease row it leaves, named). That is when
	 * an exit's pass that would have run it ends at its deadline (another callback never settled), also a pass it
	 * joined by registering while the pass ran; at a fatal error's forced exit; and in the `exit` event of a bare
	 * `process.exit`, past which nothing asynchronous runs. A keep-alive {@link cleanup} that ends at its deadline
	 * with no exit joined tells nothing: the process goes on, and a later pass runs the callback. With `exitOnly` it
	 * is called too when the process exits during a keep-alive cleanup, which skips the callback: a bare
	 * `process.exit` while that pass runs (the reason is then `EXIT`), or a signal, a fatal error or an
	 * {@link exitAfterCleanup} that joins the pass and ends the process once it ends. The reason is always the
	 * exit's, not the keep-alive pass's `MANUAL`. At a deadline it runs before the pass reports its deadline; an
	 * error it throws is dropped.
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
		try {
			const pass = cleanupPass;
			const run = (): Promise<void> | void => {
				const pending = invokeCleanup(registration, reason, keepAlive, pass);
				if (pending && registration.deadlineMs !== undefined) {
					activePassDeadline?.extend(pending, registration.deadlineMs, registration.waitMessage);
				}
				return pending;
			};
			// An `afterOthers` callback registered while a pass runs waits for that pass's others too,
			// and does not start once the pass has ended. Until it starts, that pass names it where it ends
			// or the process exits first (see CleanupPassNotStarted.report).
			const othersSettled = registration.afterOthers ? activeOthersSettled : undefined;
			const waitingIn = othersSettled ? activeNotStarted : undefined;
			waitingIn?.lateLast.add(registration);
			const pending = othersSettled
				? othersSettled.then(() => {
						if (cleanupPass !== pass || cleanupStage !== "running") return undefined;
						waitingIn?.lateLast.delete(registration);
						return run();
					})
				: run();
			if (!pending) return;
			const tracked = pending.catch(error => {
				const err = toError(error);
				logger.error("Cleanup callback failed", { err, id, stack: err.stack });
			});
			// Join the active pass so cleanup()/signal exits await it; after a
			// completed exit pass there is nothing left to join.
			activeLatePromises?.push(tracked);
			if (!registration.afterOthers) activeLateOthers?.push(tracked);
		} catch (error) {
			const err = toError(error);
			logger.error("Cleanup callback failed", { err, id, stack: err.stack });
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
	logger.debug("Cleanup already started; running late callback once", { id });
	invokeLate(reason, false);
	return cancel;
}

/**
 * Runs all cleanup callbacks without exiting, then re-arms the system so
 * resources opened afterwards are still cleaned at the eventual real exit.
 * Use this in workers or when you need to clean up but continue execution.
 */
export function cleanup(): Promise<void> {
	return runCleanup(Reason.MANUAL, true);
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

async function runQuit(
	code: number,
	exitMode: "guarded" | "native",
	options: ExitAfterCleanupOptions = {},
): Promise<void> {
	await runCleanup(Reason.MANUAL);

	if (!Bun.isMainThread) {
		return; // Workers: cleanup done, let worker exit naturally
	}

	if (options.drainStdout !== false) {
		await drainStdout();
	}

	switch (exitMode) {
		case "guarded":
			return process.exit(code);
		case "native":
			return exitProcess(code, { emitExitEvent: options.emitExitEvent === true });
	}
}

/**
 * Runs all cleanup callbacks and exits through the current `process.exit`.
 *
 * In main thread: waits for stdout drain unless disabled, then calls `process.exit()`.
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
	/** With `exit: "native"`, run synchronous exit hooks too, including terminal restoration. */
	emitExitEvent?: boolean;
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
