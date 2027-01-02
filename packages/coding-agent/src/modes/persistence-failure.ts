import { sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import type { SessionContinuation } from "../session/session-listing";
import {
	type AtomicEntryBatchState,
	SessionPersistenceIndeterminateError,
	type SessionStorageNotice,
} from "../session/session-manager";
import { namingFailedWrites } from "../session/session-storage-errors";

/** A session path as a notice shows it: shortened, on one line, with no control characters (see namingFailedWrites). */
export function noticePath(path: string): string {
	return replaceTabs(sanitizeText(shortenPath(path))).replace(/[\r\n]+/g, " ");
}

/**
 * The notice for a failure of an atomic entry batch's write, or of the repair after it, or `undefined` for any other
 * failure. Told by the batch's own record, which an observer of `SessionManager.onPersistenceError` gets beside the
 * failure: the manager rolled the batch back ({@link AtomicEntryBatchState.rolledBack}), so its entries are not in
 * memory and no write retries them. When no repair ran after the batch's write (its outcome is unknown,
 * {@link AtomicEntryBatchState.outcomeUnknown}, or the check of what an append-only batch's failed append left could
 * not read it: a {@link SessionPersistenceIndeterminateError} that attempted no repair), the write may have reached
 * the store, and the next write removes the batch's records from there if it did. After a repair that ran and
 * failed (one that attempted a repair), the store may not match memory. Fixed words say which of these happened;
 * only the store's message, after them, is cut to one line. The session path of a failed write the failure holds
 * follows it, where the message does not name it ({@link namingFailedWrites}, {@link noticePath}).
 */
export function formatUnkeptBatchFailure(failure: Error, batch: AtomicEntryBatchState | undefined): string | undefined {
	if (!batch?.rolledBack) return undefined;
	const indeterminate = failure instanceof SessionPersistenceIndeterminateError;
	const fate = batch.outcomeUnknown
		? "The outcome of its write is unknown: it may or may not have reached the session store, and the next write removes it from there."
		: indeterminate && !failure.repairAttempted
			? "It was removed from memory, and no write retries it. No repair was attempted: its write may have reached the session store, and the next write removes it from there."
			: indeterminate
				? "It was removed from memory, and no write retries it. Authoritative repair failed: the session store may not match memory."
				: "It was removed from memory, and no write retries it.";
	const store = indeterminate ? failure.operationError : failure;
	const detail = truncateToWidth(
		replaceTabs(sanitizeText(store.message)).replace(/[\r\n]+/g, " "),
		TRUNCATE_LENGTHS.LINE,
	);
	return `Session persistence failed: a batch of session entries was not kept. ${fate} ${namingFailedWrites(detail, failure, noticePath)}`;
}

/**
 * First-failure notice. The store keeps the unlanded entries in memory and
 * retries the whole transcript on the next write, so this reports a retryable
 * condition and claims nothing about durability — the write may still land.
 * A failure of an atomic batch's write is the exception: the batch is rolled
 * back out of memory (see {@link formatUnkeptBatchFailure}); `batch` is the
 * batch's record an observer gets with such a failure.
 * `sanitizeText` leaves tabs and newlines intact, so both are normalized here
 * to keep the result on one line. The session path of a failed write the
 * failure holds (a drain's report of a synchronous write names no path of its
 * own) follows the message, where it does not name it.
 */
export function formatPersistenceFailure(failure: Error | string, batch?: AtomicEntryBatchState): string {
	const unkept = typeof failure === "string" ? undefined : formatUnkeptBatchFailure(failure, batch);
	if (unkept) return unkept;
	const message = typeof failure === "string" ? failure : failure.message;
	const detail = truncateToWidth(replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
	return `Session persistence failed: ${namingFailedWrites(detail, failure, noticePath)}. Writes are retried; unsaved entries stay in memory until the store accepts them again.`;
}

/**
 * Teardown-time durability claim, emitted only while the store failure is
 * still latched at dispose: the retry never landed, so the transcript is not
 * durable and the in-memory entries are gone with the process. A latched
 * {@link SessionPersistenceIndeterminateError} is no such loss: what the store
 * holds is unknown (a write whose outcome is unknown may have landed, a repair
 * that failed may have left the store unlike memory), so the line says that
 * instead. The session path of a failed write the failure holds follows the
 * message, where it does not name it.
 */
export function formatPersistenceDurabilityFailure(failure: Error | string): string {
	const message = typeof failure === "string" ? failure : failure.message;
	const detail = namingFailedWrites(
		truncateToWidth(replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE),
		failure,
		noticePath,
	);
	if (failure instanceof SessionPersistenceIndeterminateError) {
		return `Session persistence is still failing at shutdown: ${detail}. What the session store holds is unknown: the last entries may or may not have reached it.`;
	}
	return `Session persistence is still failing at shutdown: ${detail}. The session transcript is not durable; unsaved entries are lost.`;
}

/**
 * Write one persistence diagnostic line to stderr and resolve once it is handed off: `process.stderr.write` is
 * fire-and-forget, so a line buffered behind a backpressured pipe would otherwise be lost when the process exits.
 * Rejects when the write itself throws (EPIPE).
 */
export async function writeStderrLineFlushed(line: string): Promise<void> {
	if (process.stderr.write(`${line}\n`)) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	// A closed stream never emits `drain`; resolve on error/close too so an undeliverable line cannot strand the caller.
	const settle = (): void => {
		process.stderr.off("drain", settle);
		process.stderr.off("error", settle);
		process.stderr.off("close", settle);
		resolve();
	};
	process.stderr.on("drain", settle);
	process.stderr.on("error", settle);
	process.stderr.on("close", settle);
	await promise;
}

/**
 * A {@link SessionStorageNotice} describes a usable transcript, not a failed
 * transcript write. Not truncated, because it names files and recovery commands
 * the user may need.
 */
export function formatPersistenceNotice(notice: SessionStorageNotice): string {
	let message: string;
	if (notice.reason === "archive-recovery") {
		message = `Session ${shortenPath(notice.sessionFile)} is open, but these archived artifacts are not restored: ${notice.unrestoredArtifacts.map(file => shortenPath(file)).join(", ")}. Could not restore ${notice.notRestored.join("; ")}. The archive sources are kept. Retry with \`${notice.restoreCommand}\`.`;
	} else {
		const from = shortenPath(notice.from);
		const to = shortenPath(notice.to);
		switch (notice.reason) {
			case "open-elsewhere":
				message = `Session ${from} is open for writing in another omp process, so this session now saves to ${to} instead of mixing its entries into that file.`;
				break;
			case "replaced":
				message = `Session ${from} changed on disk and no longer reads as this session; it is left untouched and this session now saves to ${to}.`;
				break;
			case "contested":
				message = `Another program kept writing to session ${from}; it is left to that writer and this session now saves to ${to}.`;
				break;
		}
	}
	return replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " ");
}

/**
 * Resume of a session file whose conversation went on in another file (see
 * {@link SessionContinuation}). Names both files, so the user sees that the
 * file they asked for was not the one opened.
 */
export function formatSessionContinuationNotice(continuation: SessionContinuation): string {
	const from = shortenPath(continuation.from);
	const to = shortenPath(continuation.session.path);
	// A session moves off its file for every SessionPersistenceNotice reason, not only another process's hold.
	let message: string;
	if (continuation.relation === "earlier") {
		message = `Session ${to}, which ${from} continues, has the newest turn of their conversation; resuming ${to}.`;
	} else if (continuation.relation === "other") {
		message = `Session ${to}, another copy of the conversation in ${from}, has its newest turn; resuming ${to}.`;
	} else if (continuation.copies > 2) {
		message = `Session ${from} went on in ${continuation.copies - 1} other files; resuming the one with the newest turn, ${to}.`;
	} else {
		message = `Session ${from} went on in ${to}; resuming ${to}.`;
	}
	return replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " ");
}

/**
 * Resume of a newer copy stored elsewhere (another machine's sessions root, another project's directory) whose
 * recorded directory does not exist on this machine: the copy opens with the launch directory `cwd` as its directory,
 * and is not moved.
 */
export function formatResumedInLaunchDirectoryNotice(sessionFile: string, recordedCwd: string, cwd: string): string {
	const message = `Session ${shortenPath(sessionFile)} last ran in ${shortenPath(recordedCwd)}, which does not exist here; resuming it in ${shortenPath(cwd)}.`;
	return replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " ");
}
