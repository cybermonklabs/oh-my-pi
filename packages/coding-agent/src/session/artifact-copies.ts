import * as path from "node:path";

/**
 * Artifact copies into a session file's artifacts directory that a move or a
 * branch started without waiting for, by the resolved destination session
 * file, each until it settles. The session goes on in that file at once, so a
 * reader that lists the directory before the copy lands misses what the copy
 * brings (see `registerPersistedSubagents`). In-process only.
 */
const pendingArtifactCopies = new Map<string, Promise<void>>();

/** Record `copied`, a background artifact copy into `sessionFile`'s artifacts directory, until it settles. */
export function trackArtifactCopy(sessionFile: string, copied: Promise<void>): void {
	const key = path.resolve(sessionFile);
	pendingArtifactCopies.set(key, copied);
	const forget = () => {
		if (pendingArtifactCopies.get(key) === copied) pendingArtifactCopies.delete(key);
	};
	copied.then(forget, forget);
}

/** The background artifact copy into `sessionFile`'s artifacts directory that has not settled yet, if any. */
export function pendingArtifactCopyInto(sessionFile: string): Promise<void> | undefined {
	return pendingArtifactCopies.get(path.resolve(sessionFile));
}
