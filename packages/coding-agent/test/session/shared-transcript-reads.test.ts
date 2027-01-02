import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	SharedTranscriptReads,
	type TranscriptPass,
	type TranscriptReadState,
} from "@oh-my-pi/pi-coding-agent/session/shared-transcript-reads";

const entries: unknown[] = [];
const manager = {};

function state(changes = 0, length = 10): TranscriptReadState {
	return { manager, entries, length, leaf: entries, changes, live: "" };
}

/** A pass the test settles by hand; `signals` holds the signal of each pass it started. */
function passes() {
	const signals: AbortSignal[] = [];
	const settlers: Array<{
		resolve: (pass: TranscriptPass) => void;
		reject: (error: unknown) => void;
		moved: (state: TranscriptReadState) => void;
	}> = [];
	const run = (signal: AbortSignal, moved: (state: TranscriptReadState) => void): Promise<TranscriptPass> => {
		signals.push(signal);
		const { promise, resolve, reject } = Promise.withResolvers<TranscriptPass>();
		settlers.push({ resolve, reject, moved });
		return promise;
	};
	const finish = (text: string, index = settlers.length - 1, keep = true) => settlers[index]!.resolve({ text, keep });
	return { run, signals, settlers, finish };
}

const outcome = (read: Promise<string>) =>
	read.then(
		text => ({ text }),
		(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
	);

describe("history reads shared between readers", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("gives readers of one owner, options and state one pass", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, finish } = passes();
		const reads = [1, 2, 3].map(() => shared.read(owner, "bare", state(), run));
		expect(signals).toHaveLength(1);
		finish("text");
		expect(await Promise.all(reads)).toEqual(["text", "text", "text"]);
	});

	it("runs a pass of its own for other options, another state or another owner", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, finish } = passes();
		const reads = [
			shared.read(owner, "bare", state(), run),
			shared.read(owner, "brief", state(), run),
			shared.read(owner, "bare", state(1), run),
			shared.read(owner, "bare", state(0, 11), run),
			shared.read({}, "bare", state(), run),
		];
		expect(signals).toHaveLength(5);
		for (let index = 0; index < 5; index++) finish(`text ${index}`, index);
		expect(await Promise.all(reads)).toEqual(["text 0", "text 1", "text 2", "text 3", "text 4"]);
	});

	it("lets a reader that aborts leave with its reason, while the pass goes on for the others", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, finish } = passes();
		const first = new AbortController();
		const second = new AbortController();
		const left = outcome(shared.read(owner, "bare", state(), run, first.signal));
		const stays = outcome(shared.read(owner, "bare", state(), run, second.signal));
		first.abort(new Error("first reader stopped"));
		expect(await left).toEqual({ error: "first reader stopped" });
		expect(signals[0]!.aborted).toBe(false);
		finish("text");
		expect(await stays).toEqual({ text: "text" });
		expect(signals).toHaveLength(1);
	});

	it("stops the pass when its last reader aborts, and a later reader starts a new one", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, finish } = passes();
		const first = new AbortController();
		const second = new AbortController();
		const reads = [
			outcome(shared.read(owner, "bare", state(), run, first.signal)),
			outcome(shared.read(owner, "bare", state(), run, second.signal)),
		];
		first.abort(new Error("first"));
		second.abort(new Error("second"));
		expect(await Promise.all(reads)).toEqual([{ error: "first" }, { error: "second" }]);
		expect(signals[0]!.aborted).toBe(true);
		const later = shared.read(owner, "bare", state(), run);
		expect(signals).toHaveLength(2);
		finish("new text");
		expect(await later).toBe("new text");
	});

	it("keeps the pass going for a reader without a signal after the others aborted", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, finish } = passes();
		const aborting = new AbortController();
		const stays = shared.read(owner, "bare", state(), run);
		const left = outcome(shared.read(owner, "bare", state(), run, aborting.signal));
		aborting.abort(new Error("stopped"));
		expect(await left).toEqual({ error: "stopped" });
		expect(signals[0]!.aborted).toBe(false);
		finish("text");
		expect(await stays).toBe("text");
	});

	it("rejects a reader whose signal aborted before it asked, and starts no pass for it", async () => {
		const shared = new SharedTranscriptReads();
		const { run, signals } = passes();
		expect(await outcome(shared.read({}, "bare", state(), run, AbortSignal.abort(new Error("gone"))))).toEqual({
			error: "gone",
		});
		expect(signals).toHaveLength(0);
	});

	it("gives a pass's error to every reader and keeps none of it", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, settlers, finish } = passes();
		const reads = [
			outcome(shared.read(owner, "bare", state(), run)),
			outcome(shared.read(owner, "bare", state(), run)),
		];
		settlers[0]!.reject(new Error("store closed"));
		expect(await Promise.all(reads)).toEqual([{ error: "store closed" }, { error: "store closed" }]);
		const again = shared.read(owner, "bare", state(), run);
		expect(signals).toHaveLength(2);
		finish("text");
		expect(await again).toBe("text");
		expect(shared.keptBytes).toBe(8);
	});

	it("serves a finished text to readers of the same key until the time limit after its last reader", async () => {
		vi.useFakeTimers();
		const shared = new SharedTranscriptReads({ keepMs: 60, keepBytes: 1000 });
		const owner = {};
		const { run, signals, finish } = passes();
		const first = shared.read(owner, "bare", state(), run);
		finish("text");
		expect(await first).toBe("text");
		vi.advanceTimersByTime(40);
		expect(await shared.read(owner, "bare", state(), run)).toBe("text");
		vi.advanceTimersByTime(40);
		// 80 ms after the pass, 40 ms after its last reader: still kept.
		expect(await shared.read(owner, "bare", state(), run)).toBe("text");
		expect(signals).toHaveLength(1);
		vi.advanceTimersByTime(61);
		expect(shared.keptBytes).toBe(0);
		const later = shared.read(owner, "bare", state(), run);
		expect(signals).toHaveLength(2);
		finish("later");
		expect(await later).toBe("later");
	});

	it("keeps finished texts within the byte limit, the oldest out first, and no text larger than it", async () => {
		const shared = new SharedTranscriptReads({ keepMs: 60_000, keepBytes: 100 });
		const { run, signals, finish } = passes();
		const owners = [{}, {}, {}, {}];
		for (const [index, owner] of owners.slice(0, 3).entries()) {
			const read = shared.read(owner, "bare", state(), run);
			finish(String(index).repeat(20));
			await read;
		}
		// Two bytes a character: 40 bytes each, so the third pushed the first out.
		expect(shared.keptBytes).toBe(80);
		void shared.read(owners[1]!, "bare", state(), run);
		void shared.read(owners[2]!, "bare", state(), run);
		expect(signals).toHaveLength(3);
		const first = shared.read(owners[0]!, "bare", state(), run);
		expect(signals).toHaveLength(4);
		finish("0".repeat(20));
		await first;

		const large = shared.read(owners[3]!, "bare", state(), run);
		finish("x".repeat(51));
		expect(await large).toBe("x".repeat(51));
		expect(shared.keptBytes).toBeLessThanOrEqual(100);
		const again = shared.read(owners[3]!, "bare", state(), run);
		expect(signals).toHaveLength(6);
		finish("y");
		await again;
	});

	it("keeps only the newest state's text of one owner and options", async () => {
		const shared = new SharedTranscriptReads({ keepMs: 60_000, keepBytes: 1000 });
		const owner = {};
		const { run, signals, finish } = passes();
		const older = shared.read(owner, "bare", state(0), run);
		finish("older");
		await older;
		const newer = shared.read(owner, "bare", state(1), run);
		finish("newer");
		await newer;
		expect(shared.keptBytes).toBe(10);
		const back = shared.read(owner, "bare", state(0), run);
		expect(signals).toHaveLength(3);
		finish("older");
		await back;
	});

	it("drops an owner's texts when it is forgotten, and keeps none it finishes later", async () => {
		const shared = new SharedTranscriptReads({ keepMs: 60_000, keepBytes: 1000 });
		const owner = {};
		const { run, signals, finish } = passes();
		const kept = shared.read(owner, "bare", state(0), run);
		finish("kept");
		await kept;
		const running = shared.read(owner, "brief", state(0), run);
		shared.forget(owner);
		expect(shared.keptBytes).toBe(0);
		finish("late");
		expect(await running).toBe("late");
		expect(shared.keptBytes).toBe(0);
		void shared.read(owner, "brief", state(0), run);
		expect(signals).toHaveLength(3);
	});

	it("drops an owner's kept text once the owner reads from another manager or entries list", async () => {
		const shared = new SharedTranscriptReads({ keepMs: 60_000, keepBytes: 1000 });
		const owner = {};
		const { run, finish } = passes();
		for (const next of [
			{ ...state(), manager: {} },
			{ ...state(), entries: [] },
		]) {
			const kept = shared.read(owner, "bare", state(), run);
			finish("kept");
			await kept;
			expect(shared.keptBytes).toBe(8);
			void shared.read(owner, "brief", next, run);
			expect(shared.keptBytes).toBe(0);
		}
	});

	it("serves a text its pass marks not to keep only to the readers that waited for it", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, finish } = passes();
		const reads = [shared.read(owner, "bare", state(), run), shared.read(owner, "bare", state(), run)];
		finish("once", 0, false);
		expect(await Promise.all(reads)).toEqual(["once", "once"]);
		void shared.read(owner, "bare", state(), run);
		expect(signals).toHaveLength(2);
	});

	it("lets a reader of the state a pass started over at join that pass, and keeps its text for that state", async () => {
		const shared = new SharedTranscriptReads({ keepMs: 60_000, keepBytes: 1000 });
		const owner = {};
		const { run, signals, settlers, finish } = passes();
		const first = shared.read(owner, "bare", state(0), run);
		settlers[0]!.moved(state(1));
		const second = shared.read(owner, "bare", state(1), run);
		expect(signals).toHaveLength(1);
		finish("moved");
		expect(await Promise.all([first, second])).toEqual(["moved", "moved"]);
		expect(await shared.read(owner, "bare", state(1), run)).toBe("moved");
		void shared.read(owner, "bare", state(0), run);
		expect(signals).toHaveLength(2);
	});

	/** A pass that waits for writes through the shared read's `waitForWrites` when the test asks it to. */
	function waitingPasses() {
		const signals: AbortSignal[] = [];
		const waits: Array<(writes: Promise<void>) => Promise<void>> = [];
		const settlers: Array<PromiseWithResolvers<TranscriptPass>> = [];
		const run = (
			signal: AbortSignal,
			_moved: (state: TranscriptReadState) => void,
			waitForWrites: (writes: Promise<void>) => Promise<void>,
		): Promise<TranscriptPass> => {
			signals.push(signal);
			waits.push(waitForWrites);
			const settler = Promise.withResolvers<TranscriptPass>();
			settlers.push(settler);
			return settler.promise;
		};
		return { run, signals, waits, settlers };
	}

	it("lets a reader out of time for the session's writes leave while the pass waits for them, and not while it builds", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, waits, settlers } = waitingPasses();
		const limit = new AbortController();
		let limited: { text: string } | { error: string } | undefined;
		void outcome(shared.read(owner, "bare", state(), run, undefined, limit.signal)).then(result => {
			limited = result;
		});
		const unlimited = outcome(shared.read(owner, "bare", state(), run));
		// Out of time while the pass builds: the reader stays.
		limit.abort(new Error("out of time for the writes"));
		await Promise.resolve();
		expect(limited).toBeUndefined();
		// The pass starts over and waits for the writes: the reader out of time leaves, the pass goes on.
		const writes = Promise.withResolvers<void>();
		const waited = outcome(waits[0]!(writes.promise).then(() => ""));
		for (let step = 0; step < 5 && !limited; step++) await Promise.resolve();
		expect(limited).toEqual({ error: "out of time for the writes" });
		expect(signals[0]!.aborted).toBe(false);
		writes.resolve();
		expect(await waited).toEqual({ text: "" });
		settlers[0]!.resolve({ text: "text", keep: true });
		expect(await unlimited).toEqual({ text: "text" });
	});

	it("stops a pass that waits for the session's writes when its last reader runs out of time, and lets a reader out of time that joins it leave", async () => {
		const shared = new SharedTranscriptReads();
		const owner = {};
		const { run, signals, waits } = waitingPasses();
		const first = new AbortController();
		const read = outcome(shared.read(owner, "bare", state(), run, undefined, first.signal));
		const writes = Promise.withResolvers<void>();
		const waited = outcome(waits[0]!(writes.promise).then(() => ""));
		// A reader whose time for the writes ran out before it joined leaves at once.
		const late = outcome(shared.read(owner, "bare", state(), run, undefined, AbortSignal.abort(new Error("late"))));
		expect(await late).toEqual({ error: "late" });
		expect(signals).toHaveLength(1);
		expect(signals[0]!.aborted).toBe(false);
		first.abort(new Error("out of time for the writes"));
		expect(await read).toEqual({ error: "out of time for the writes" });
		expect(signals[0]!.aborted).toBe(true);
		expect(await waited).toEqual({ error: "No reader waits for this history read" });
	});
});
