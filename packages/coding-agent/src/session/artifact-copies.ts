import * as path from "node:path";

/**
 * How long a subagent transcript whose parent's lease is lost waits for the parent to go on in a sibling; a reader of
 * a session's artifacts waits as long for a copy into them ({@link awaitSessionArtifactsCopied}).
 */
export const PARENT_MOVE_WAIT_MS = 1000;

/**
 * This process is still copying a session's artifacts into a file's directory (a move, a branch or a fork) past the
 * wait of {@link awaitSessionArtifactsCopied}: the directory holds only part of them, so read it again later.
 */
export class SessionArtifactsPendingError extends Error {
	constructor(sessionFile: string) {
		super(`The artifacts of ${sessionFile} are still being copied in from another session; try again.`);
		this.name = "SessionArtifactsPendingError";
	}
}

/**
 * The running copies of a session's artifacts into another session's directory (`copySessionArtifacts`: a move to a
 * sibling, a branch or a fork), by the resolved session file each copies into. An entry stays until its copy
 * settles, whatever the manager that started it does meanwhile (moves again, switches away, closes), and another copy
 * into the same file replaces it with an entry that settles once both have. In-process only.
 */
const pendingArtifactCopies = new Map<string, Promise<void>>();

/** Records `copied`, a copy into the artifacts of `sessionFile`, in {@link pendingArtifactCopies}; returns it. */
export function trackArtifactCopy(sessionFile: string, copied: Promise<void>): Promise<void> {
	const key = path.resolve(sessionFile);
	const earlier = pendingArtifactCopies.get(key);
	const pending = earlier ? Promise.all([earlier, copied]).then(() => undefined) : copied;
	pendingArtifactCopies.set(key, pending);
	const drop = () => {
		if (pendingArtifactCopies.get(key) === pending) pendingArtifactCopies.delete(key);
	};
	pending.then(drop, drop);
	return copied;
}

/**
 * Holds readers of the artifacts of `sessionFile` from now, before a fork writes that file. `done` adopts the copy
 * passed to `settle`; settling without a copy releases the reservation after a failed write.
 */
export function reserveArtifactCopy(sessionFile: string): {
	sessionFile: string;
	done: Promise<void>;
	settle: (copied?: Promise<void>) => void;
} {
	const reserved = Promise.withResolvers<void>();
	trackArtifactCopy(sessionFile, reserved.promise);
	return { sessionFile, done: reserved.promise, settle: copied => reserved.resolve(copied) };
}

/** The copies into the artifacts of `sessionFile` still running, as one promise that settles once all have, if any. */
export function pendingArtifactCopyInto(sessionFile: string): Promise<void> | undefined {
	return pendingArtifactCopies.get(path.resolve(sessionFile));
}

/**
 * Waits until the artifacts directory of `sessionFile` holds what a copy into it brings there, when this process is
 * still copying a session's artifacts into it ({@link pendingArtifactCopies}); at once otherwise. A move copies in
 * the background, keeping a large directory off the turn loop, and a fork's file is written before its copy runs,
 * so a reader that lists the directory (subagent transcripts, tool artifacts) waits here first. It waits as long as a
 * subagent waits for its parent's move ({@link PARENT_MOVE_WAIT_MS}), for every copy into the file that starts
 * meanwhile too, and throws {@link SessionArtifactsPendingError} past that, so the reader fails and can retry instead
 * of reading part of the directory. False, and no more waiting, once `shouldContinue` says no.
 */
export async function awaitSessionArtifactsCopied(
	sessionFile: string,
	shouldContinue: () => boolean = () => true,
): Promise<boolean> {
	const key = path.resolve(sessionFile);
	const deadline = performance.now() + PARENT_MOVE_WAIT_MS;
	// A copy into the same file that starts while this waits replaces the entry: wait for that one too, by the
	// same deadline.
	for (let copied = pendingArtifactCopies.get(key); copied; copied = pendingArtifactCopies.get(key)) {
		let done = false;
		const settled = copied.then(() => {
			done = true;
		});
		while (!done) {
			if (!shouldContinue()) return false;
			const left = deadline - performance.now();
			if (left <= 0) throw new SessionArtifactsPendingError(sessionFile);
			await Promise.race([settled, Bun.sleep(Math.min(20, left))]);
		}
	}
	return true;
}
