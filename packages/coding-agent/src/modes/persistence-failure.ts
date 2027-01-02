import { sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import type { ColdStoreNotice } from "../session/cold-entry-store";
import type { SessionContinuation } from "../session/session-listing";
import type { SessionStorageNotice } from "../session/session-manager";

/**
 * First-failure notice. The store keeps the unlanded entries in memory and
 * retries the whole transcript on the next write, so this reports a retryable
 * condition and claims nothing about durability — the write may still land.
 * `sanitizeText` leaves tabs and newlines intact, so both are normalized here
 * to keep the result on one line.
 */
export function formatPersistenceFailure(message: string): string {
	const detail = truncateToWidth(replaceTabs(sanitizeText(message)).replace(/[\r\n]+/g, " "), TRUNCATE_LENGTHS.LINE);
	return `Session persistence failed: ${detail}. Writes are retried; unsaved entries stay in memory until the store accepts them again.`;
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
export function formatPersistenceNotice(notice: SessionStorageNotice | ColdStoreNotice): string {
	let message: string;
	if (notice.reason === "cold-store") {
		const detail = replaceTabs(sanitizeText(notice.detail)).replace(/[\r\n]+/g, " ");
		switch (notice.backing) {
			case "primary":
				return `Older session entries will use a new file in the usual temporary directory. Reason: ${detail}`;
			case "fallback":
				return `Older session entries will use a file in a fresh private temporary directory. Reason: ${detail}`;
			case "memory":
				return `Older session entries will be kept compressed in memory. Reason: ${detail}`;
		}
	}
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
			case "damaged":
				message = `Session ${from} held no session header; its bytes are kept in ${shortenPath(notice.keptCopy ?? "")}. This session keeps its id and saves its whole conversation to ${from} again.`;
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
