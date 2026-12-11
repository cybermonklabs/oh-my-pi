import type { SessionMessageEntryLike } from "../../../session/transcript/transcript-entry";

/**
 * Parsed message and model metadata relevant to a transcript viewer, plus the custom entries holding
 * the last frames of backgrounded calls' jobs (`jobResultOf`).
 */
export type AgentTranscriptEntry =
	| SessionMessageEntryLike
	| { type: "model_change"; model: string }
	| { type: "custom"; customType: string; timestamp: string; data?: unknown };

/** Size and modification time of a stored transcript. */
export interface AgentTranscriptStat {
	size: number;
	mtimeMs: number;
}

/** Transcript reads and session parsing supplied by the host. */
export interface AgentTranscriptSource {
	stat(path: string): AgentTranscriptStat;
	/** UTF-8 text from byte `offset`, optionally capped at `maxBytes`. */
	readFrom(path: string, offset: number, maxBytes?: number): Promise<string>;
	parseEntries(text: string): AgentTranscriptEntry[];
}
