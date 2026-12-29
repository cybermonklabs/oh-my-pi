import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { copySessionArtifacts } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { TranscriptPlacement } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import {
	beginLeaseMove,
	confirmWriterClaim,
	journalWrite,
	type WriterLease,
} from "@oh-my-pi/pi-coding-agent/session/writer-lease";

/**
 * A writer lease on the session journal `file` of `storage`, and its release: as the session the journal holds (its
 * header's id) when it holds one, since a store claims a journal only for its own session, else under a fresh id.
 */
export async function leaseOn(
	storage: SessionStorage,
	file: string,
): Promise<{ lease: WriterLease; sessionId: string; release: () => void }> {
	const sessionId = (await readSessionHeaderId(file, storage)) ?? Bun.randomUUIDv7();
	const release = storage.claimSession?.(sessionId, file, { writer: true });
	const lease = await confirmWriterClaim(storage, { sessionId, file, release }, { fresh: true });
	return { lease, sessionId, release: () => release?.() };
}

/** Copy the transcripts under `fromDir` into `toDir` the one way a session's tree is written: under its lease. */
export async function copyTreeUnderLease(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern = "*.jsonl",
): Promise<TranscriptPlacement[]> {
	const file = `${toDir}.jsonl`;
	const { lease, sessionId, release } = await leaseOn(storage, file);
	try {
		return await journalWrite(lease, sessionId, file, { kind: "tree-copy", fromDir, toDir, pattern });
	} finally {
		release();
	}
}

/**
 * Move the transcripts under `fromDir` to `toDir` the one way a session's tree moves: inside its lease's move, under
 * the lease of the session whose journal (`<fromDir>.jsonl`) the tree belongs to, as a session moves its own tree.
 */
export async function moveTreeUnderLease(
	storage: SessionStorage,
	fromDir: string,
	toDir: string,
	pattern = "*.jsonl",
): Promise<TranscriptPlacement[]> {
	const file = `${fromDir}.jsonl`;
	const { lease, sessionId, release } = await leaseOn(storage, file);
	const settle = beginLeaseMove(lease, `${toDir}.jsonl`);
	try {
		return await journalWrite(lease, sessionId, file, { kind: "tree-move", fromDir, toDir, pattern });
	} finally {
		settle(false);
		release();
	}
}

/**
 * Copy the artifacts of the session at `source` into the session at `destination` the one way a session's tree is
 * written: under the destination's lease ({@link copySessionArtifacts}).
 */
export async function copyArtifactsUnderLease(
	storage: SessionStorage,
	source: string,
	destination: string,
): Promise<void> {
	const { lease, sessionId, release } = await leaseOn(storage, destination);
	try {
		await copySessionArtifacts(source, destination, lease, sessionId);
	} finally {
		release();
	}
}
