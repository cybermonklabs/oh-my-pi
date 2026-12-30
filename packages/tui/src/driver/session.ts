/**
 * The process's terminal, for code that has no driver in hand: out-of-band
 * escape sequences (title, OSC 52 clipboard, shell integration), desktop
 * notifications, identity/capability lookups, and the crash-path restore.
 *
 * A started {@link ProcessTerminalDriver} claims the terminal until it stops.
 * While one does, sequences take its ordered output path, so they can never
 * land inside a frame's escape sequence; without one they go straight to
 * stdout and identity comes from the environment.
 */
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { releaseTerminalOutput } from "@oh-my-pi/pi-utils/terminal-output-guard";
import { type DetectedTerminal, detectTerminal } from "./caps/detect";
import type { TerminalCapabilities } from "./contract";
import type { ProcessTerminalDriver } from "./index";
import type { TerminalIdentity, TerminalStdinListenerMap } from "./io";
import { sendNotification, type TerminalNotification } from "./notify";

let active: ProcessTerminalDriver | null = null;
let restore: ((reason?: postmortem.Reason) => void) | undefined;
let handBackAfterFatal: ((reason: postmortem.Reason) => Promise<void> | undefined) | undefined;
const pendingOutputDrains = new Set<() => void>();
let restoreRegistered = false;
let detected: DetectedTerminal | undefined;
let stdoutErrorsHandled = false;
let activeStdinListeners: TerminalStdinListenerMap | null = null;

/**
 * Record `driver` as the terminal's owner (its `start`). `restoreOwner` hands the terminal back
 * synchronously. `fatalHandBack`, when given, hands it back asynchronously after a fatal error on a
 * terminal that must answer an exit fence, and returns undefined when it restored nothing.
 */
export function claimTerminal(
	driver: ProcessTerminalDriver,
	restoreOwner: (reason?: postmortem.Reason) => void,
	stdinListeners?: TerminalStdinListenerMap,
	fatalHandBack?: (reason: postmortem.Reason) => Promise<void> | undefined,
): void {
	active = driver;
	restore = restoreOwner;
	handBackAfterFatal = fatalHandBack;
	activeStdinListeners = stdinListeners ?? null;
	if (restoreRegistered) return;
	restoreRegistered = true;
	postmortem.register("terminal-restore", restoreAtExit);
}

/**
 * postmortem's terminal restore. Exits and signals restore synchronously ({@link emergencyTerminalRestore}),
 * so no cleanup deadline can drop restore bytes still queued for a stalled terminal or let a report overtake
 * them. A fatal error still has an event loop: a TSP terminal first gets the owner's asynchronous hand-back,
 * which keeps raw mode until the terminal answers the exit fence and its pending acknowledgements are read;
 * the synchronous restore then drains whatever is left, also when that hand-back fails.
 */
function restoreAtExit(reason: postmortem.Reason): Promise<void> | void {
	let handingBack: Promise<void> | undefined;
	if (reason === postmortem.Reason.UNCAUGHT_EXCEPTION || reason === postmortem.Reason.UNHANDLED_REJECTION) {
		try {
			handingBack = handBackAfterFatal?.(reason);
		} catch {
			// Falls through to the synchronous restore.
		}
	}
	if (!handingBack) return emergencyTerminalRestore(reason);
	return handingBack.finally(() => emergencyTerminalRestore(reason));
}

/**
 * Release ownership if `driver` holds it (its `stop`). Keep `drainOutput` available
 * to emergency cleanup until the returned disposer is called after the final flush/close.
 */
export function releaseTerminal(driver: ProcessTerminalDriver, drainOutput?: () => void): (() => void) | undefined {
	if (active === driver) {
		active = null;
		restore = undefined;
		handBackAfterFatal = undefined;
		activeStdinListeners = null;
	}
	if (!drainOutput) return undefined;
	pendingOutputDrains.add(drainOutput);
	return () => {
		pendingOutputDrains.delete(drainOutput);
	};
}

/** The started driver that owns the terminal in this thread, if any. */
export function activeTerminalDriver(): ProcessTerminalDriver | null {
	return active;
}

/** Stdin listeners owned by the active terminal driver, if any. */
export function activeTerminalStdinListeners(): TerminalStdinListenerMap | null {
	return activeStdinListeners;
}

function environmentTerminal(): DetectedTerminal {
	detected ??= detectTerminal(Bun.env, { platform: process.platform });
	return detected;
}

/** The terminal's identity: the running driver's (probes included), else what the environment says. */
export function terminalIdentity(): TerminalIdentity {
	return active?.identity ?? environmentTerminal().identity;
}

/** The terminal's capabilities: the running driver's, else the environment's pre-probe defaults. */
export function terminalCapabilities(): TerminalCapabilities {
	return active?.capabilities ?? environmentTerminal().capabilities;
}

/**
 * Write an out-of-band escape sequence: through the running driver, else
 * straight to stdout (best-effort; a closed stdout never throws into the
 * caller). A worker thread cannot reach the main thread's driver and would
 * write around its frames, so off the main thread nothing is written.
 */
export function writeTerminalSequence(data: string): void {
	if (!Bun.isMainThread) return;
	if (active) {
		active.writeRaw(data);
		return;
	}
	// An `error` listener keeps EPIPE/EIO on a closed stdout from crashing the process.
	if (!stdoutErrorsHandled) {
		stdoutErrorsHandled = true;
		process.stdout.on("error", () => {});
	}
	try {
		process.stdout.write(data);
	} catch {
		// Best-effort.
	}
}

/** Raise a desktop notification through the terminal (see `notify.ts`). */
export function notifyTerminal(message: string | TerminalNotification): void {
	if (active) {
		active.notify(message);
		return;
	}
	const { notify, richNotifications } = environmentTerminal().identity;
	sendNotification(message, { protocol: notify, rich: richNotifications, env: Bun.env, write: writeTerminalSequence });
}

/**
 * Hand the terminal back from a crash or hard-exit path: stdout and stderr go back
 * to the terminal (fatal reports must show), and the driver restores modes and
 * synchronously drains output without a deadline, even when releasing raw mode throws.
 * Registered with postmortem once a driver has started.
 */
export function emergencyTerminalRestore(reason?: postmortem.Reason): void {
	try {
		restore?.(reason);
	} catch {
		// The terminal may already be gone.
	} finally {
		for (const drainOutput of pendingOutputDrains) {
			try {
				drainOutput();
			} catch {
				// One failed drain must not skip another stopped driver's output.
			}
		}
		releaseTerminalOutput();
	}
}
