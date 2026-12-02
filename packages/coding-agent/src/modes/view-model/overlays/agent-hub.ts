/** Result of one host-backed transcript read for the Agent Hub viewer. */
export interface AgentHubRemoteTranscript {
	text: string;
	newSize: number;
	/** Terminal read failure reported by the host; guests should surface it instead of retrying hot. */
	error?: string;
}

/** Guest-side proxy for hub actions executed on the collab host. */
export interface AgentHubRemote {
	chat(id: string, text: string): void;
	kill(id: string): void;
	revive(id: string): void;
	/**
	 * Mirrors readFileIncremental: text from fromByte (complete JSONL lines), newSize = next fromByte base; null = temporarily unavailable.
	 * `atRecordStart`: a whole record the caller read ends at fromByte; the host answers newSize 0 when none ends there now.
	 */
	readTranscript(
		id: string,
		fromByte: number,
		options?: { atRecordStart?: boolean },
	): Promise<AgentHubRemoteTranscript | null>;
}
