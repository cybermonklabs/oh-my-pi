import { sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs, shortenPath, TRUNCATE_LENGTHS, truncateToWidth } from "@oh-my-pi/pi-tui/render/render-utils";
import type { SessionContinuation } from "../session/session-listing";
import {
	type AtomicEntryBatchState,
	LeftTranscriptWriteError,
	SessionPersistenceIndeterminateError,
	type SessionPersistenceNotice,
} from "../session/session-manager";
import { namingFailedWrites } from "../session/session-storage-errors";

/**
 * A `dispose()` rejection and every failure inside it. A rejection may BE the failure a caller is looking for and
 * be an `AggregateError` at the same time — `SessionPersistenceIndeterminateError` is one, and a store still
 * refusing at teardown rejects with that very object — so the rejection itself is always the first answer here.
 * It may also WRAP that failure: a disposal that could not finish writes a transition left and then failed to
 * close its own writer carries both in one error, so the transcripts the refusals name survive into the one
 * message a reader is shown. A caller asking "is this the exclusive stop" or "is this the latched store failure"
 * is asking about the failures, not about the envelope, and asks it of all of them, at any depth: an aggregate
 * can carry an aggregate, and nothing promises it will not.
 */
export function disposalFailures(error: unknown): unknown[] {
	if (!(error instanceof AggregateError)) return [error];
	return [error, ...(error.errors as unknown[]).flatMap(disposalFailures)];
}

/**
 * The notice for a failure of an atomic entry batch's write, or of the repair after it, or `undefined` for any other
 * failure. Told by the batch's own record, which an observer of `SessionManager.onPersistenceError` gets beside the
 * failure: the manager rolled the batch back ({@link AtomicEntryBatchState.rolledBack}), so its entries are not in
 * memory and no write retries them. After a write whose outcome is unknown
 * ({@link AtomicEntryBatchState.outcomeUnknown}) no repair ran: the write may still have committed, and the next write
 * removes the batch's records from the store if it did. After a repair that ran and failed (a
 * {@link SessionPersistenceIndeterminateError} that attempted one), the store may not match memory. Fixed words say
 * which of these happened; only the store's message, after them, is cut to one line. The session path of a failed
 * write the failure holds follows it, where the message does not name it ({@link namingFailedWrites}).
 */
export function formatUnkeptBatchFailure(failure: Error, batch: AtomicEntryBatchState | undefined): string | undefined {
	if (!batch?.rolledBack) return undefined;
	const indeterminate = failure instanceof SessionPersistenceIndeterminateError;
	const fate = batch.outcomeUnknown
		? "The outcome of its write is unknown: it may or may not have reached the session store, and the next write removes it from there."
		: indeterminate && failure.repairAttempted
			? "It was removed from memory, and no write retries it. Authoritative repair failed: the session store may not match memory."
			: "It was removed from memory, and no write retries it.";
	const store = indeterminate ? failure.operationError : failure;
	const detail = truncateToWidth(
		replaceTabs(sanitizeText(store.message)).replace(/[\r\n]+/g, " "),
		TRUNCATE_LENGTHS.LINE,
	);
	return `Session persistence failed: a batch of session entries was not kept. ${fate} ${namingFailedWrites(detail, failure, shortenPath)}`;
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
	if (failure instanceof LeftTranscriptWriteError) return formatLeftTranscriptWriteFailure(failure);
	const unkept = typeof failure === "string" ? undefined : formatUnkeptBatchFailure(failure, batch);
	if (unkept) return unkept;
	const message = typeof failure === "string" ? failure : failure.message;
	const detail = truncateToWidth(replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
	return `Session persistence failed: ${namingFailedWrites(detail, failure, shortenPath)}. Writes are retried; unsaved entries stay in memory until the store accepts them again.`;
}

/**
 * A {@link LeftTranscriptWriteError}: a committed session transition could not write what the session emitted
 * meanwhile to the transcript it left. Says what is lost and where, and promises no retry: nothing retries it, and
 * the session's current transcript keeps saving.
 */
export function formatLeftTranscriptWriteFailure(error: LeftTranscriptWriteError): string {
	const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
	const detail = truncateToWidth(replaceTabs(sanitizeText(cause)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
	const message = `Session transcript ${shortenPath(error.sessionFile)} lacks ${error.unwritten} event(s) a session transition could not write there (${detail}). Nothing retries them; the current session keeps saving.`;
	return replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " ");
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
		shortenPath,
	);
	if (failure instanceof SessionPersistenceIndeterminateError) {
		return `Session persistence is still failing at shutdown: ${detail}. What the session store holds is unknown: the last entries may or may not have reached it.`;
	}
	return `Session persistence is still failing at shutdown: ${detail}. The session transcript is not durable; unsaved entries are lost.`;
}

/**
 * A {@link SessionPersistenceNotice}: saving continues, so this claims no
 * failure. Not truncated, because the notice names the session files the user
 * may need to find.
 */
export function formatPersistenceNotice(notice: SessionPersistenceNotice): string {
	const from = shortenPath(notice.from);
	const to = shortenPath(notice.to);
	let message: string;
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
