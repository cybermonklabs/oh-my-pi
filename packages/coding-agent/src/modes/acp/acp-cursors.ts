/**
 * Session cursors: the places in a conversation that an ACP client can go back to.
 *
 * A client that asks with `clientCapabilities.session.cursors` gets a `cursor_update` for each of its messages that
 * started a turn, and gives its `cursorId` to `_session/rewind` to take that message and all after it back.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../../session/async-job-delivery";
import { INTERRUPTED_THINKING_MESSAGE_TYPE } from "../../session/messages";
import { isRolloverInterjection, isTranscriptEntry, type TranscriptEntry } from "../../session/session-context";
import type { SessionEntry } from "../../session/session-entries";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
	TAN_RESULT_MESSAGE_TYPE,
} from "../../session/transcript/messages";
import { isUserRequestEntry, transcriptEntryMessage } from "../../session/transcript/transcript-entry";

/** Takes a message of the client and all after it out of the conversation. */
export const SESSION_REWIND_METHOD = "_session/rewind";

/**
 * Custom entry that a rewind writes at the place the conversation goes on from: a load takes the branch of the newest
 * row, so without a row of its own the move would last only until the process ends.
 */
export const REWIND_ENTRY_TYPE = "session-rewind";

/** Answer to `_session/rewind`. `busy`: a turn runs or starts. `backgroundWork`: a job's or subagent's result is still to come. */
export type SessionRewindResult = { rewound: true } | { rewound: false; reason: "busy" | "backgroundWork" };

const BEFORE = "before:";

/** Whether `entry` is a user's message that started a turn. A steered one joined a turn, and an agent's is no one's to take back. */
export function startsUserTurn(entry: SessionEntry): boolean {
	if (!isUserRequestEntry(entry) || isRolloverInterjection(entry)) return false;
	if (entry.type !== "message" || entry.message.role !== "user") return true;
	return entry.message.synthetic !== true && entry.message.attribution !== "agent";
}

/** The cursor before row `entryId`. `messageId` names the replayed message it belongs to; without it, the running turn's. */
export function cursorUpdate(sessionId: string, entryId: string, messageId?: string): SessionNotification {
	return {
		sessionId,
		update: {
			sessionUpdate: "cursor_update",
			cursorId: `${BEFORE}${entryId}`,
			capabilities: { rewind: {} },
			...(messageId === undefined ? {} : { anchor: { type: "user_message", messageId, position: "before" } }),
		},
	};
}

/** The row on `branch` that `cursorId` stands before; undefined for a cursor that was never given for this branch. */
export function cursorEntry(branch: readonly SessionEntry[], cursorId: string): TranscriptEntry | undefined {
	if (!cursorId.startsWith(BEFORE)) return undefined;
	const id = cursorId.slice(BEFORE.length);
	const entry = branch.find(row => row.id === id);
	return entry && isTranscriptEntry(entry) && startsUserTurn(entry) ? entry : undefined;
}

/**
 * Finds the row behind a message of the rebuilt context, which carries no row IDs, for rows on `branch` that take a
 * cursor. Two such rows of one millisecond, which only an imported conversation can hold, get none.
 */
export function replayedCursorRows(branch: readonly SessionEntry[]): (message: AgentMessage) => string | undefined {
	const key = (message: AgentMessage): string => `${message.role}:${message.timestamp}`;
	const rows = new Map<string, string | undefined>();
	for (const entry of branch) {
		if (!isTranscriptEntry(entry) || !startsUserTurn(entry)) continue;
		const message = transcriptEntryMessage(entry);
		if (message) rows.set(key(message), rows.has(key(message)) ? undefined : entry.id);
	}
	return message => rows.get(key(message));
}

/** Custom rows that report from outside a turn, kept also when a run took them as its input. */
const REPORT_TYPES = new Set([
	ASYNC_RESULT_MESSAGE_TYPE,
	ASYNC_NOTIFY_MESSAGE_TYPE,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
	TAN_RESULT_MESSAGE_TYPE,
	"irc:incoming",
	"envoy-message",
]);
/** Custom rows about the turn itself. */
const TURN_NOTES = new Set([INTERRUPTED_THINKING_MESSAGE_TYPE, "advisor"]);

/** Whether a model wrote `row`. The note of a run that ended without a request holds nothing. */
function isModelReply(row: SessionEntry): boolean {
	if (row.type !== "message" || row.message.role !== "assistant") return false;
	const { stopReason, content } = row.message;
	if (stopReason !== "error" && stopReason !== "aborted") return true;
	return content.some(block => block.type !== "text" || block.text.trim().length > 0);
}

/** The background job that the tool call of this row started. */
function startedJobs(row: SessionEntry): string[] {
	if (row.type !== "message" || row.message.role !== "toolResult") return [];
	const details: unknown = row.message.details;
	if (!isRecord(details) || !isRecord(details.async)) return [];
	return typeof details.async.jobId === "string" ? [details.async.jobId] : [];
}

/** Whether every job that a result row reports is one of `jobs`. */
function reportsOnly(details: unknown, jobs: ReadonlySet<unknown>): boolean {
	if (!isRecord(details) || !Array.isArray(details.jobs) || details.jobs.length === 0) return false;
	return details.jobs.every(job => isRecord(job) && jobs.has(job.jobId));
}

/**
 * The rows behind `at` that no model had read and that are not part of the message that goes: text that waited since
 * before it, and what came in from outside its turn, such as a job's result or a peer's message. A rewind that cuts
 * `left` before `at` copies them to its new end. The result of a job leaves with the call that started the job.
 */
export function unreadRows(left: readonly SessionEntry[], at: TranscriptEntry): SessionEntry[] {
	const behind = left.slice(left.findIndex(row => row.id === at.id) + 1);
	const sent = transcriptEntryMessage(at)?.timestamp ?? 0;
	const gone = new Set(behind.flatMap(startedJobs));
	return behind.slice(behind.findLastIndex(isModelReply) + 1).filter(row => {
		if (row.type === "message") {
			const { role, timestamp } = row.message;
			// A file that a waiting text named is older than the message; one that the message named is not.
			if (role === "user") return timestamp <= sent;
			return (role === "developer" || role === "fileMention") && timestamp < sent;
		}
		if (row.type !== "custom_message" || row.excludeFromContext || TURN_NOTES.has(row.customType)) return false;
		if (row.customType === ASYNC_RESULT_MESSAGE_TYPE && reportsOnly(row.details, gone)) return false;
		// A run takes the notes of its own turn as input; a row without that mark came in on its own.
		return REPORT_TYPES.has(row.customType) || row.startedTurn !== true || Date.parse(row.timestamp) < sent;
	});
}
