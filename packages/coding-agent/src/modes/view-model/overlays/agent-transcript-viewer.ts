<<<<<<< HEAD
import type * as fs from "node:fs";
import type { CompactionEntry } from "../../../session/session-entries";
||||||| 571236a1085b
import type * as fs from "node:fs";
=======
import type { EntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
>>>>>>> 899836acd5f0
import type { SessionMessageEntryLike } from "../../../session/transcript/transcript-entry";

/**
 * Parsed messages, compaction entries and model metadata relevant to a transcript viewer, plus the custom entries holding
 * the last frames of backgrounded calls' jobs (`jobResultOf`).
 */
export type AgentTranscriptEntry =
	| SessionMessageEntryLike
	| CompactionEntry
	| { type: "model_change"; model: string }
	| { type: "custom"; customType: string; timestamp: string; data?: unknown }
	| (EntryPatchRecord & { timestamp: string });

/** Size and modification time of a stored transcript. */
export interface AgentTranscriptStat {
	size: number;
	mtimeMs: number;
}

/** Transcript reads and session parsing supplied by the host. */
export interface AgentTranscriptSource {
	stat(path: string): AgentTranscriptStat;
	/**
	 * UTF-8 text from byte `offset`, optionally capped at `maxBytes`. Without a cap, a long transcript may return
	 * a window of at least 8 MiB whose last newline lies in its second half. The viewer overlaps up to 4096
	 * characters of rendered text and reads on from the last complete line on the next poll.
	 */
	readFrom(path: string, offset: number, maxBytes?: number): Promise<string>;
	parseEntries(text: string): AgentTranscriptEntry[];
}
