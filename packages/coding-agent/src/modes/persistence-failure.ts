import * as path from "node:path";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs, shortenPath, TRUNCATE_LENGTHS, truncateToWidth } from "@oh-my-pi/pi-tui/render/render-utils";
import type { SessionContinuation } from "../session/session-listing";
import {
	LeftTranscriptWriteError,
	SessionExclusiveStopError,
	type SessionPersistenceNotice,
} from "../session/session-manager";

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
	return `Session persistence failed: ${persistenceFailureDetail(failure)}. Writes are retried; unsaved entries stay in memory until the store accepts them again.`;
}

/**
 * A persistence failure's message on one line, cut at {@link TRUNCATE_LENGTHS.LINE}, as every persistence warning
 * shows it (this notice and the interactive warning line). A failure that names the journal it refused — an error
 * with a `path`, as the store's refusals and file system errors carry — keeps that journal's file name in front of
 * the cut: where the cut message does not show it, the file name leads the line, so a long directory never hides
 * which transcript failed.
 */
export function persistenceFailureDetail(failure: Error | string): string {
	const message = typeof failure === "string" ? failure : failure.message;
	const detail = truncateToWidth(replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
	const journal = typeof failure === "string" ? undefined : (failure as { path?: unknown }).path;
	if (typeof journal !== "string" || journal.length === 0) return detail;
	const name = replaceTabs(sanitizeText(path.basename(journal))).replace(/[\r\n]+/g, " ");
	return detail.includes(name) ? detail : `${name}: ${detail}`;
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
 * durable and the in-memory entries are gone with the process.
 */
export function formatPersistenceDurabilityFailure(message: string): string {
	const detail = truncateToWidth(replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
	return `Session persistence is still failing at shutdown: ${detail}. The session transcript is not durable; unsaved entries are lost.`;
}

/**
 * What the print and RPC exits write to stderr, one line each, for a `dispose()` rejection, or `undefined` when the
 * rejection is not theirs to report and must escape. It is theirs when it holds an `OMP_SESSION_EXCLUSIVE=1` stop or
 * the store failure still latched at teardown (`latched`), at any depth (see {@link disposalFailures}); either ends
 * the process 1. The latched failure gets the teardown durability claim. The stop gets no line: its own stop line is
 * on stderr already, as the rejection waits for it.
 *
 * When the rejection holds more than that one failure, its own message follows. A disposal that could not finish
 * the writes a transition left, and then failed again as it closed, rejects with one error that carries every
 * failure, and only that error's message names each transcript that refused one of those writes: the failure an
 * exit recognizes inside it names none of them, so reporting that failure alone says that something was not saved
 * without saying where. That line is not truncated, because the session files it names are what the reader has to
 * find.
 */
export function disposalFailureReport(rejection: unknown, latched: Error | undefined): string[] | undefined {
	const failures = disposalFailures(rejection);
	let recognized: unknown = failures.find(failure => failure instanceof SessionExclusiveStopError);
	const lines: string[] = [];
	if (recognized === undefined) {
		if (!latched || !failures.includes(latched)) return undefined;
		recognized = latched;
		// The store is still failing at teardown, so this is the moment the transcript stops being retryable and
		// becomes lost.
		lines.push(formatPersistenceDurabilityFailure(latched.message));
	}
	if (rejection !== recognized) {
		const message = rejection instanceof Error ? rejection.message : String(rejection);
		lines.push(`Session disposal failed: ${replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " ")}.`);
	}
	return lines;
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
