import * as fs from "node:fs";

/** Sidecar marker retained beside a child transcript after an explicit kill. */
const AGENT_TOMBSTONE_SUFFIX = ".tombstone";

/** Path of the kill marker for a subagent transcript (`<transcript>.jsonl.tombstone`). */
export function getAgentTombstonePath(sessionFile: string): string {
	return `${sessionFile}${AGENT_TOMBSTONE_SUFFIX}`;
}

/**
 * The local file that marks `sessionFile`, a transcript some other store holds, as killed; undefined where none does.
 * A build that kept transcripts in SQL still wrote the marker there, alone. Beside a transcript file it marks that
 * file's agent, which only shares the path.
 */
export function localMarkerOfStoredAgent(sessionFile: string): string | undefined {
	const marker = getAgentTombstonePath(sessionFile);
	return fs.existsSync(marker) && !fs.existsSync(sessionFile) ? marker : undefined;
}
