import { sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs, shortenPath, TRUNCATE_LENGTHS, truncateToWidth } from "@oh-my-pi/pi-tui/render/render-utils";
import type { SessionContinuation } from "../session/session-listing";
import { LeftTranscriptWriteError, type SessionPersistenceNotice } from "../session/session-manager";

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
 * First-failure notice. The store keeps the unlanded entries in memory and
 * retries the whole transcript on the next write, so this reports a retryable
 * condition and claims nothing about durability — the write may still land.
 * `sanitizeText` leaves tabs and newlines intact, so both are normalized here
 * to keep the result on one line.
 */
export function formatPersistenceFailure(failure: Error | string): string {
	if (failure instanceof LeftTranscriptWriteError) return formatLeftTranscriptWriteFailure(failure);
	const message = typeof failure === "string" ? failure : failure.message;
	const detail = truncateToWidth(replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
	return `Session persistence failed: ${detail}. Writes are retried; unsaved entries stay in memory until the store accepts them again.`;
}

/**
 * A {@link LeftTranscriptWriteError}: a committed session transition could not write what the session emitted
 * meanwhile to the transcript it left, or the store refused a write there that the drain of that transcript took
 * after the session moved on (no count: the refusal does not say which of the session's events the write held).
 * Says what is lost and where, and promises no retry: nothing retries it, and the session's current transcript keeps
 * saving.
 */
export function formatLeftTranscriptWriteFailure(error: LeftTranscriptWriteError): string {
	const cause = error.cause instanceof Error ? error.cause.message : String(error.cause);
	const detail = truncateToWidth(replaceTabs(sanitizeText(cause)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
	const file = shortenPath(error.sessionFile);
	const message =
		error.unwritten === undefined
			? `Session transcript ${file} lacks the events of a write the store refused after the session moved on (${detail}). Nothing retries it; the current session keeps saving.`
			: `Session transcript ${file} lacks ${error.unwritten} event(s) a session transition could not write there (${detail}). Nothing retries them; the current session keeps saving.`;
	return replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " ");
}

/**
 * Teardown-time durability claim, emitted only while the store failure is
 * still latched at dispose: the retry never landed, so the transcript is not
 * durable and the in-memory entries are gone with the process.
 */
export function formatPersistenceDurabilityFailure(message: string): string {
	const detail = truncateToWidth(replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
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
		case "open-elsewhere": {
			const by = notice.holder ? ` (host ${notice.holder.host}, pid ${notice.holder.pid})` : "";
			message = `Session ${from} is open for writing in another omp process${by}, so this session now saves to ${to} instead of mixing its entries into that file.`;
			if (notice.notKept) {
				message += ` The ${notice.notKept.entries} entries before its newest compaction are not in ${to}: that process can still rewrite them, and nothing proves they are the ones this session read, so ${to} starts at that compaction's summary.`;
			}
			break;
		}
		case "replaced":
			message = `Session ${from} changed on disk and no longer reads as this session; it is left untouched and this session now saves to ${to}.`;
			if (notice.notKept) {
				message += ` The ${notice.notKept.entries} entries before its newest compaction are not in ${to}: the changed file no longer proves they are this session's, so ${to} starts at that compaction's summary.`;
			}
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
