/**
 * Contract: of a session resumed from its newest compaction, a fence a read answers by loading the older history is
 * reported by no turn end while the load runs and by no flush once the load answers it; a load that fails, or a close
 * while it still runs, sends the fence to the sink. A fence a reader outside the manager builds on the held entries
 * enters the manager's ledger, and a failure flushed once RPC's writer has closed goes to the earlier sink.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { closeRpcOutput, registerRpcHistoryFailureSink } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink as captureSink,
	HISTORY_FAILURE_KINDS as KINDS,
	HISTORY_FAILURE_LABELS as LABELS,
	macrotask,
	meetHistoryFailure as meet,
	type OpenedFromCut,
	openFromCut,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

let dir: TempDir;
let file: string;

beforeAll(async () => {
	dir = TempDir.createSync("@omp-history-fence-answers-");
	file = await writeSessionReadFromItsCut(dir.path());
	return () => dir.remove();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a fence a reader outside the manager meets on the held entries", () => {
	// If this regresses, a fence turn recovery or maintenance builds itself (`heldHistoryNotLoaded`) enters no ledger,
	// so one that nothing answers or delivers reaches no one.
	it("is recorded in the manager's ledger, which sends it to the sink when nothing answers it", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		try {
			const fence = opened.manager.heldHistoryNotLoaded("find a turn's entry before the cut");
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("a read past the held entries"), error: fence },
			]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});
});

describe("RPC mode's history-failure sink once its writer closed", () => {
	// If this regresses, a failure flushed once RPC's writer has closed goes into the closed writer, which drops it.
	it.each(KINDS)("sends a %s flushed after the writer closed to the earlier sink", async kind => {
		const sink = captureSink();
		const frames: object[] = [];
		const restore = registerRpcHistoryFailureSink(async frame => {
			frames.push(frame);
			return true;
		});
		const opened = await openFromCut(file, dir.path());
		try {
			await closeRpcOutput({ close: async () => {} }, restore);
			const error = meet(kind, opened);
			opened.manager.flushHistoryFailures();

			expect(frames).toEqual([]);
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS[kind]), error }]);
		} finally {
			restore();
			await opened.manager.close();
			sink.restore();
		}
	});
});

describe("a fence a read answers by loading the older history", () => {
	/**
	 * Starts `withHistory` on a manager opened from its cut, its read meeting the fence and its `loadHistory` waiting
	 * for `gate` before it loads (or rejecting with `gate`'s failure). Answers the fence and the read's promise.
	 */
	function readPastTheCut(opened: OpenedFromCut, gate: Promise<void>, owner: "caller" | "maintenance" = "caller") {
		const fences: SessionHistoryNotLoadedError[] = [];
		const load = opened.manager.loadHistory.bind(opened.manager);
		spyOn(opened.manager, "loadHistory").mockImplementation(async reason => {
			await gate;
			return load(reason);
		});
		const through = owner === "caller" ? opened.manager.withHistory : opened.manager.withMaintenanceHistory;
		const read = through.call(opened.manager, () => {
			try {
				return opened.manager.getEntries().length;
			} catch (error) {
				if (error instanceof SessionHistoryNotLoadedError) fences.push(error);
				throw error;
			}
		});
		expect(fences).toHaveLength(1);
		return { fence: fences[0]!, read };
	}

	// If this regresses, a turn that ends while a read still loads the history it asked for reports that read's fence as
	// a failure, or a fence the load then answered is reported anyway.
	it("keeps a fence whose load is still running from a turn end's flush, and reports nothing once the load answers it", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		const gate = Promise.withResolvers<void>();
		try {
			const { read } = readPastTheCut(opened, gate.promise);
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([]);

			gate.resolve();
			expect(await read).toBeGreaterThan(320);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});

	// If this regresses, a fence whose load fails counts as answered, so the failed read reaches nobody.
	it("sends a fence whose load fails to the sink", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		const gate = Promise.withResolvers<void>();
		try {
			const { fence, read } = readPastTheCut(opened, gate.promise);
			const loadFailure = new Error("the older entries cannot be read");
			gate.reject(loadFailure);
			await expect(read).rejects.toBe(loadFailure);
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS.fence), error: fence }]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});

	// If this regresses, a session that closes while a read still loads the history its fence asked for loses that
	// fence: the answer it waited for can no longer land.
	it("sends a fence whose load is still running when the manager closes to the sink", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		const gate = Promise.withResolvers<void>();
		try {
			const { fence, read } = readPastTheCut(opened, gate.promise);
			void read.catch(() => {});
			await opened.manager.close();
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS.fence), error: fence }]);
		} finally {
			gate.resolve();
			sink.restore();
		}
	});

	// If this regresses, quitting a healthy resumed session while its automatic maintenance still loads the history a
	// projection asked for shows that projection's fence as an error, though nothing waited for its answer.
	it("drops a fence an automatic maintenance read still loads when the manager closes", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		const gate = Promise.withResolvers<void>();
		try {
			const { read } = readPastTheCut(opened, gate.promise, "maintenance");
			void read.catch(() => {});
			await opened.manager.close();
			expect(sink.reports).toEqual([]);
		} finally {
			gate.resolve();
			sink.restore();
		}
	});

	/**
	 * Reads past the cut through `read` on a manager whose loads leave the older history unread, as a session switch
	 * during the load to another session read from its newest compaction on leaves it: the retry meets a newer fence.
	 * The second load rejects. Answers every fence the reads met and the read's outcome.
	 */
	async function readAcrossASwitch(opened: OpenedFromCut, through: "withHistory" | "withHistoryAsync") {
		const fences: SessionHistoryNotLoadedError[] = [];
		const loadFailure = new Error("the switched-to session's older entries cannot be read");
		let loads = 0;
		spyOn(opened.manager, "loadHistory").mockImplementation(async () => {
			if (++loads > 1) throw loadFailure;
		});
		const readEntries = () => {
			try {
				return opened.manager.getEntries().length;
			} catch (error) {
				if (error instanceof SessionHistoryNotLoadedError) fences.push(error);
				throw error;
			}
		};
		const read =
			through === "withHistory"
				? opened.manager.withHistory(readEntries)
				: opened.manager.withHistoryAsync(async () => readEntries());
		const outcome = await read.then(
			() => undefined,
			(error: unknown) => error,
		);
		return { fences, outcome, loadFailure };
	}

	// If this regresses, a read whose retry after a session switch meets the other session's fence reports both fences:
	// the first one's read is the same read, whose outcome the second carries.
	it("reports only the newer fence where a withHistory retry after a switch meets it", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		try {
			const { fences, outcome } = await readAcrossASwitch(opened, "withHistory");
			expect(fences).toHaveLength(2);
			expect(outcome).toBe(fences[1]);
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS.fence), error: fences[1] }]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});

	// If this regresses, a withHistoryAsync read whose retry after a switch meets the other session's fence, whose load
	// then fails, reports both fences for one failed read.
	it("reports only the newer fence where a withHistoryAsync retry after a switch meets it and its load fails", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		try {
			const { fences, outcome, loadFailure } = await readAcrossASwitch(opened, "withHistoryAsync");
			expect(fences).toHaveLength(2);
			expect(outcome).toBe(loadFailure);
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS.fence), error: fences[1] }]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});
});
