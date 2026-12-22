/**
 * Contract: a guard failure a session manager throws from its own reads of the stored history (a reducer window's
 * range read, a branch fallback's refusal), not only from its fence or an ended guard, is recorded in its ledger, so a
 * catch that swallows it still costs a late report, never a lost one.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { memoryTranscriptReducer, readMemoryTranscript } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { unmatchedReducerBody } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	type OpenedFromCut,
	openFromCut,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

let fixtureDir: TempDir;
let fixtureFile: string;
let opened: OpenedFromCut | undefined;

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-history-failure-recording-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	return () => fixtureDir.remove();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await opened?.manager.close();
	opened = undefined;
});

async function swallowed(read: () => Promise<unknown>): Promise<unknown> {
	try {
		await read();
	} catch (error) {
		return error;
	}
	throw new Error("expected the read to fail");
}

describe("a session manager's own history-guard failures", () => {
	// If this regresses, a reducer window whose stored read fails throws an error no ledger holds: a caller that
	// swallows it loses it.
	it("records a reducer window's failed stored read, so a swallowed one reaches the sink", async () => {
		opened = await openFromCut(fixtureFile, fixtureDir.path());
		const disk = new Error("EIO: the disk went away");
		spyOn(FileSessionStorage.prototype, "readBytesRange").mockRejectedValue(disk);
		spyOn(FileSessionStorage.prototype, "readChunks").mockImplementation(() => {
			throw disk;
		});
		const sink = captureHistoryFailureSink();
		let error: unknown;
		try {
			error = await swallowed(() => readMemoryTranscript(opened!.manager, { recallTurns: 200 }));
			opened.manager.flushHistoryFailures();
		} finally {
			sink.restore();
		}

		expect(error).toBeInstanceOf(SessionHistoryNotLoadedError);
		if (!(error instanceof SessionHistoryNotLoadedError)) throw error;
		expect(error.message).toContain("EIO: the disk went away");
		expect(sink.reports).toEqual([{ work: expect.stringContaining("a read of the stored history"), error }]);
	});

	// If this regresses, a branch fallback that refuses a refusal it cannot answer throws it unrecorded.
	it("records a branch fallback's refusal it cannot answer, so a swallowed one reaches the sink", async () => {
		opened = await openFromCut(fixtureFile, fixtureDir.path());
		const manager = opened.manager;
		const refusal = unmatchedReducerBody(memoryTranscriptReducer, "a stored body whose id or digest disagrees");
		const sink = captureHistoryFailureSink();
		let error: unknown;
		try {
			error = await swallowed(() =>
				manager.readReducerBranchFallback(
					memoryTranscriptReducer,
					{ recallTurns: 1 },
					manager.captureReducerBranch(entry => entry),
					Date.now(),
					refusal,
					"memory",
				),
			);
			manager.flushHistoryFailures();
		} finally {
			sink.restore();
		}

		expect(error).toBe(refusal);
		expect(sink.reports).toEqual([{ work: expect.stringContaining("refused"), error: refusal }]);
	});
});
