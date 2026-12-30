/**
 * Warnings a session-storage provider gives the user (`SessionStorageModuleHost.warnUser`).
 *
 * Storage resolves before any mode starts, so a warning raised then waits here, in order, until the
 * running mode attaches the place it shows warnings: interactive mode's `showWarning`, stderr in the
 * print, RPC and ACP modes. Once a mode has attached, each warning goes straight to it.
 */
import chalk from "@oh-my-pi/pi-utils/chalk";

const queued: string[] = [];
let show: ((message: string) => void) | undefined;

/** Show `message` to the user as one line, now when a mode has attached, else once one does. */
export function warnStorageUser(message: string): void {
	const line = message.replace(/[\r\n]+/g, " ");
	if (show) show(line);
	else queued.push(line);
}

/**
 * Show storage warnings through `next` from now on, the queued ones first. Answers the detach, which
 * makes later warnings wait again unless another mode has attached since.
 */
export function attachStorageUserWarnings(next: (message: string) => void): () => void {
	show = next;
	for (const message of queued.splice(0)) next(message);
	return () => {
		if (show === next) show = undefined;
	};
}

/** The stderr line of a storage warning, without its newline. */
export function storageWarningLine(message: string): string {
	return chalk.yellow(`Warning: ${message}`);
}

/** The stderr form of a storage warning, for the modes whose stdout is their output or protocol. */
export function writeStorageWarningToStderr(message: string): void {
	process.stderr.write(`${storageWarningLine(message)}\n`);
}
