import { FileSessionStorage, type SessionStorage } from "../session/session-storage";

/** Sidecar marker retained beside a child transcript after an explicit kill. */
const AGENT_TOMBSTONE_SUFFIX = ".tombstone";

/** Path of the kill marker for a subagent transcript (`<transcript>.jsonl.tombstone`). */
export function getAgentTombstonePath(sessionFile: string): string {
	return `${sessionFile}${AGENT_TOMBSTONE_SUFFIX}`;
}

/**
 * Whether what lies beside a subagent's transcript in `storage` (its output, its patches, its kill marker) is a local
 * file: for a transcript that is a local file, and for one a key-indexed store (SQL, Redis) holds, since such a store
 * holds transcripts alone. Any other backend keeps its own kill markers, and a local file at the path of one of its
 * transcripts belongs to another transcript.
 */
export function hasLocalSidecars(storage: SessionStorage): boolean {
	return storage instanceof FileSessionStorage || storage.isLoaded !== undefined;
}
