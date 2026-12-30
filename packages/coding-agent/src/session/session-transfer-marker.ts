/**
 * The transcript entries that record a session moving between machines, and how they are read: the pure readers
 * that `session-transfer.ts`, the open of a session and the resume record's carry rule share, with no dependency on
 * the session manager.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { FileEntry, FileEntryDraft } from "./session-entries";

/** `customType` of the transcript entries that record a session moving between machines. */
export const SESSION_TRANSFER_MESSAGE_TYPE = "session-transfer";

/**
 * Structured details of a {@link SESSION_TRANSFER_MESSAGE_TYPE} entry:
 * - `arrived` — unpacked here from `fromCwd` on another machine into `cwd`;
 * - `departed` — this copy was handed to `to` and is stale from here on;
 * - `forked` — a stale copy (`source`) was resumed, so it continued as a fork.
 */
export type SessionTransferDetails =
	| { kind: "arrived"; fromCwd: string; cwd: string }
	| { kind: "departed"; to: string }
	| { kind: "forked"; source: string; to: string };

/** Transfer details of `entry`, or `undefined` when it is not a session-transfer marker. */
export function sessionTransferDetails(entry: FileEntry | FileEntryDraft): SessionTransferDetails | undefined {
	if (entry.type !== "custom_message" || entry.customType !== SESSION_TRANSFER_MESSAGE_TYPE) return undefined;
	const details = entry.details;
	if (!isRecord(details)) return undefined;
	switch (details.kind) {
		case "arrived":
			return typeof details.fromCwd === "string" && typeof details.cwd === "string"
				? { kind: "arrived", fromCwd: details.fromCwd, cwd: details.cwd }
				: undefined;
		case "departed":
			return typeof details.to === "string" ? { kind: "departed", to: details.to } : undefined;
		case "forked":
			return typeof details.source === "string" && typeof details.to === "string"
				? { kind: "forked", source: details.source, to: details.to }
				: undefined;
		default:
			return undefined;
	}
}

/** The latest session-transfer marker in append order, if any. */
export function lastSessionTransfer(
	entries: readonly (FileEntry | FileEntryDraft)[],
): SessionTransferDetails | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const details = sessionTransferDetails(entries[index]);
		if (details) return details;
	}
	return undefined;
}
