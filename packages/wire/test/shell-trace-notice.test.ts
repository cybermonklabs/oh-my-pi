/**
 * A trace carries its counts as decimal strings, so none rounds past 2^53 or wraps past 2^64 - 1, and the replay
 * notice (`shellTraceReplayNotice`) names every cut before the trace's first event exactly: the journal's drops per
 * limit, the events a live journal saved to the run's trace artifact, and the ones a result's preview left out. The
 * native journal saturates its counts at 2^64 - 1, so a count that reaches it reads "more than". A sealed trace
 * artifact (`fromStart`) never warns that it starts mid-trace, and names the events it dropped at its size limit as a
 * skip only when it kept a head before them (`after`). A final result (`ended`) does not promise that the events its
 * live journal saved replay once the run ends. A lineage table that overflowed names nothing by itself; the events the
 * trace dropped with the processes and runs it dropped (`lineageEventsDropped`) are a skip the notice counts.
 */
import { describe, expect, it } from "bun:test";
import { isShellTrace, type ShellTrace, type ShellTraceHistoryDrop, shellTraceReplayNotice } from "@oh-my-pi/pi-wire";

const MAX = (1n << 64n) - 1n;
const MORE_THAN_MAX = "more than 18,446,744,073,709,551,615";

/** A valid trace with no history, carrying `fields`. */
function trace(fields: Partial<ShellTrace> = {}): ShellTrace {
	return { v: 1, seq: 1, t_ns: 0, script: "true", units: [], ...fields };
}

function drop(
	limit: ShellTraceHistoryDrop["limit"],
	max: bigint | number,
	events: bigint | number,
	after?: bigint | number,
): ShellTraceHistoryDrop {
	const counts = { limit, max: String(max), events: String(events) };
	return after === undefined ? counts : { ...counts, after: String(after) };
}

describe("a shell trace's counts", () => {
	it("round-trips 2^53 + 1 events through JSON and names them exactly", () => {
		const events = (1n << 53n) + 1n;
		const sent = trace({ historyTruncated: true, historyDropped: [drop("events", 20_000, events)] });
		const received: unknown = JSON.parse(JSON.stringify(sent));
		if (!isShellTrace(received)) throw new Error("Expected the trace to validate after JSON");
		expect(received.historyDropped?.[0]?.events).toBe("9007199254740993");
		expect(shellTraceReplayNotice(received)).toBe(
			"Replay starts after 9,007,199,254,740,993 events the trace journal dropped at its limit of 20,000 events",
		);
	});

	it("names a count that reaches 2^64 - 1, and a sum past it, as more than 2^64 - 1", () => {
		expect(shellTraceReplayNotice(trace({ historyDropped: [drop("events", 20_000, MAX)] }))).toBe(
			`Replay starts after ${MORE_THAN_MAX} events the trace journal dropped at its limit of 20,000 events`,
		);
		expect(shellTraceReplayNotice(trace({ historyCut: String(MAX) }))).toBe(
			`Replay starts after ${MORE_THAN_MAX} events this result's preview left out`,
		);
		// The control: one less is exact.
		expect(shellTraceReplayNotice(trace({ historyCut: String(MAX - 1n) }))).toBe(
			"Replay starts after 18,446,744,073,709,551,614 events this result's preview left out",
		);
		const sum = trace({
			historyDropped: [drop("events", 20_000, MAX - 9n), drop("outputBytes", 2 * 1024 * 1024, 10n)],
		});
		expect(isShellTrace(sum)).toBe(true);
		expect(shellTraceReplayNotice(sum)).toBe(
			`Replay starts after ${MORE_THAN_MAX} events the trace journal dropped at its limits of 20,000 events (18,446,744,073,709,551,606) and 2 MiB of output (10)`,
		);
		const each = trace({ historyDropped: [drop("events", 20_000, MAX), drop("outputBytes", 2 * 1024 * 1024, 1n)] });
		expect(shellTraceReplayNotice(each)).toBe(
			`Replay starts after ${MORE_THAN_MAX} events the trace journal dropped at its limits of 20,000 events (${MORE_THAN_MAX}) and 2 MiB of output (1)`,
		);
		const kinds = trace({ historyDropped: [drop("events", 20_000, 2)], historyCut: String(MAX) });
		expect(shellTraceReplayNotice(kinds)).toBe(
			`Replay starts after ${MORE_THAN_MAX} events: 2 the trace journal dropped at its limit of 20,000 events, and ${MORE_THAN_MAX} this result's preview left out`,
		);
	});

	it("accepts only whole decimal counts up to 2^64 - 1, and a legacy safe-integer number", () => {
		const valid = drop("events", 20_000, 10_013);
		expect(isShellTrace(trace({ historyDropped: [valid] }))).toBe(true);
		expect(isShellTrace(trace({ historyDropped: [{ limit: "events", max: 20_000, events: 10_013 }] }))).toBe(true);
		expect(isShellTrace(trace({ historyDropped: [drop("artifactBytes", 16 * 1024 * 1024, 1)] }))).toBe(true);
		expect(isShellTrace(trace({ historyDropped: [drop("events", 20_000, MAX)] }))).toBe(true);
		for (const events of [
			"-1",
			"1.5",
			"01",
			"1e3",
			" 1",
			"",
			"many",
			String(MAX + 1n),
			-1,
			1.5,
			2 ** 53,
			Number.NaN,
		]) {
			expect(isShellTrace(trace({ historyDropped: [{ ...valid, events } as ShellTraceHistoryDrop] }))).toBe(false);
			expect(isShellTrace(trace({ historyDropped: [{ ...valid, max: events } as ShellTraceHistoryDrop] }))).toBe(
				false,
			);
		}
		expect(
			isShellTrace(trace({ historyDropped: [{ ...valid, limit: "lines" } as unknown as ShellTraceHistoryDrop] })),
		).toBe(false);
		expect(isShellTrace(trace({ historyDropped: [{ limit: "events", events: "1" } as ShellTraceHistoryDrop] }))).toBe(
			false,
		);
		for (const key of ["historyCut", "historySpilled", "lineageDropped", "lineageEventsDropped"] as const) {
			expect(isShellTrace(trace({ [key]: "19703" } as Partial<ShellTrace>))).toBe(true);
			expect(isShellTrace(trace({ [key]: String(MAX) } as Partial<ShellTrace>))).toBe(true);
			for (const bad of [19_703, "-1", "1.5", "01", String(MAX + 1n)])
				expect(isShellTrace(trace({ [key]: bad } as unknown as Partial<ShellTrace>))).toBe(false);
		}
	});

	it("accepts an artifact drop's head count as a decimal string", () => {
		for (const after of ["0", "1", "20303", String(MAX)])
			expect(isShellTrace(trace({ historyDropped: [drop("artifactBytes", 1024, 5, BigInt(after))] }))).toBe(true);
		for (const after of [3, "-1", "1.5", "01", "", String(MAX + 1n)]) {
			const bad = { ...drop("artifactBytes", 1024, 5), after } as unknown as ShellTraceHistoryDrop;
			expect(isShellTrace(trace({ historyDropped: [bad] }))).toBe(false);
		}
	});
});

describe("shellTraceReplayNotice", () => {
	it("names the journal's drops at one limit", () => {
		expect(shellTraceReplayNotice(trace({ historyDropped: [drop("events", 20_000, 10_013)] }))).toBe(
			"Replay starts after 10,013 events the trace journal dropped at its limit of 20,000 events",
		);
		expect(shellTraceReplayNotice(trace({ historyDropped: [drop("outputBytes", 2 * 1024 * 1024, 1)] }))).toBe(
			"Replay starts after 1 event the trace journal dropped at its limit of 2 MiB of output",
		);
	});

	it("names each limit's drops and their sum", () => {
		const both = trace({ historyDropped: [drop("events", 20_000, 7), drop("outputBytes", 2 * 1024 * 1024, 5)] });
		expect(shellTraceReplayNotice(both)).toBe(
			"Replay starts after 12 events the trace journal dropped at its limits of 20,000 events (7) and 2 MiB of output (5)",
		);
	});

	it("names each limit in MiB, KiB or bytes", () => {
		const one = (limit: ShellTraceHistoryDrop["limit"], max: number) =>
			shellTraceReplayNotice(trace({ historyDropped: [drop(limit, max, 2)] }));
		expect(one("bytes", 8 * 1024 * 1024)).toBe(
			"Replay starts after 2 events the trace journal dropped at its limit of 8 MiB of payload",
		);
		expect(one("artifactBytes", 16 * 1024 * 1024)).toBe(
			"Replay starts after 2 events the trace journal dropped at its limit of 16 MiB of trace artifact",
		);
		expect(one("outputBytes", 1536)).toBe(
			"Replay starts after 2 events the trace journal dropped at its limit of 1,536 bytes of output",
		);
		expect(one("outputBytes", 3072)).toBe(
			"Replay starts after 2 events the trace journal dropped at its limit of 3 KiB of output",
		);
		expect(one("bytes", 1_000_001)).toBe(
			"Replay starts after 2 events the trace journal dropped at its limit of 1,000,001 bytes of payload",
		);
	});

	it("names a preview's cut, and a live journal's saved events", () => {
		expect(shellTraceReplayNotice(trace({ historyCut: "19703" }))).toBe(
			"Replay starts after 19,703 events this result's preview left out",
		);
		expect(shellTraceReplayNotice(trace({ historySpilled: "4000" }))).toBe(
			"Replay starts after 4,000 events the trace journal saved to the run's trace artifact; they replay once the run ends",
		);
	});

	it("once the run ended, says this result cannot replay the saved events", () => {
		const ended = { ended: true };
		expect(shellTraceReplayNotice(trace({ historySpilled: "47015" }), ended)).toBe(
			"Replay starts after 47,015 events the trace journal saved to the run's trace artifact, which this result cannot replay",
		);
		expect(shellTraceReplayNotice(trace({ historySpilled: "1" }), ended)).toBe(
			"Replay starts after 1 event the trace journal saved to the run's trace artifact, which this result cannot replay",
		);
		const both = trace({ historyDropped: [drop("events", 20_000, 3)], historySpilled: "2" });
		expect(shellTraceReplayNotice(both, ended)).toBe(
			"Replay starts after 5 events: 3 the trace journal dropped at its limit of 20,000 events, and 2 the trace journal saved to the run's trace artifact, which this result cannot replay",
		);
		// The other cuts read the same whether or not the run ended.
		const others: Partial<ShellTrace>[] = [{ historyCut: "19703" }, { historyDropped: [drop("events", 20_000, 7)] }];
		for (const fields of others)
			expect(shellTraceReplayNotice(trace(fields), ended)).toBe(shellTraceReplayNotice(trace(fields)));
		expect(shellTraceReplayNotice(trace({ historySpilled: "4000" }), { ended: false })).toContain(
			"they replay once the run ends",
		);
	});

	it("names every kind with its own count, in the order drops, saved, cut", () => {
		expect(
			shellTraceReplayNotice(
				trace({ historyDropped: [drop("outputBytes", 2 * 1024 * 1024, 2_811)], historyCut: "389" }),
			),
		).toBe(
			"Replay starts after 3,200 events: 2,811 the trace journal dropped at its limit of 2 MiB of output, and 389 this result's preview left out",
		);
		expect(
			shellTraceReplayNotice(
				trace({
					historyCut: "3",
					historySpilled: "2",
					historyDropped: [drop("artifactBytes", 16 * 1024 * 1024, 1)],
				}),
			),
		).toBe(
			"Replay starts after 6 events: 1 the trace journal dropped at its limit of 16 MiB of trace artifact, 2 the trace journal saved to the run's trace artifact, and 3 this result's preview left out",
		);
	});

	it("says a trace cut before the counts did not record how many, and names nothing for a whole trace", () => {
		expect(shellTraceReplayNotice(trace({ historyTruncated: true }))).toBe(
			"Replay starts mid-trace: the trace journal dropped earlier events and did not record how many",
		);
		expect(shellTraceReplayNotice(trace())).toBeUndefined();
		expect(shellTraceReplayNotice(trace({ historyTruncated: true, historyDropped: [] }))).toBeUndefined();
		expect(shellTraceReplayNotice(trace({ historyDropped: [drop("events", 20_000, 0)] }))).toBeUndefined();
	});

	it("names nothing for a lineage table that overflowed", () => {
		expect(shellTraceReplayNotice(trace({ lineageDropped: "4001" }))).toBeUndefined();
		expect(shellTraceReplayNotice(trace({ lineageDropped: "4001" }), { fromStart: true })).toBeUndefined();
		expect(shellTraceReplayNotice(trace({ lineageDropped: String(MAX), historyCut: "2" }))).toBe(
			"Replay starts after 2 events this result's preview left out",
		);
	});

	it("names the events the trace dropped with the processes its lineage tables dropped, as a skip", () => {
		const skip = "from processes the trace stopped tracking at its lineage limit";
		expect(shellTraceReplayNotice(trace({ lineageDropped: "4001", lineageEventsDropped: "1" }))).toBe(
			`Replay skips 1 event ${skip}`,
		);
		expect(shellTraceReplayNotice(trace({ lineageEventsDropped: "12345" }), { fromStart: true })).toBe(
			`Replay skips 12,345 events ${skip}`,
		);
		expect(shellTraceReplayNotice(trace({ lineageEventsDropped: String(MAX) }))).toBe(
			`Replay skips ${MORE_THAN_MAX} events ${skip}`,
		);
		expect(shellTraceReplayNotice(trace({ lineageEventsDropped: "0" }))).toBeUndefined();
		// After the head, before the units drawn without source.
		expect(shellTraceReplayNotice(trace({ historyCut: "2", lineageEventsDropped: "3", unitsDropped: "1" }))).toBe(
			[
				"Replay starts after 2 events this result's preview left out",
				`Replay skips 3 events ${skip}`,
				"Replay draws the commands of 1 compiled unit without source: the trace dropped them at its limit on unit bytes",
			].join(" · "),
		);
	});

	it("from a sealed artifact's start, never says the replay starts mid-trace", () => {
		const fromStart = { fromStart: true };
		// An artifact written before the counts, or one whose lineage table overflowed before `lineageDropped`.
		expect(shellTraceReplayNotice(trace({ historyTruncated: true }), fromStart)).toBeUndefined();
		expect(shellTraceReplayNotice(trace({ historyTruncated: true, lineageDropped: "4001" }), fromStart)).toBe(
			undefined,
		);
		// Counted cuts still read as before.
		expect(
			shellTraceReplayNotice(
				trace({ historyTruncated: true, historyDropped: [drop("events", 20_000, 10_013)] }),
				fromStart,
			),
		).toBe("Replay starts after 10,013 events the trace journal dropped at its limit of 20,000 events");
	});

	it("from a sealed artifact's start, names the drops after its head as a skip in a sentence of their own", () => {
		const fromStart = { fromStart: true };
		const capped = trace({
			historyTruncated: true,
			historyDropped: [drop("artifactBytes", 16 * 1024 * 1024, 12_345, 20_303)],
		});
		expect(shellTraceReplayNotice(capped, fromStart)).toBe(
			"Replay skips 12,345 events the trace artifact dropped at its limit of 16 MiB",
		);
		expect(shellTraceReplayNotice(trace({ historyDropped: [drop("artifactBytes", 3072, 1, 1)] }), fromStart)).toBe(
			"Replay skips 1 event the trace artifact dropped at its limit of 3 KiB",
		);
		// Any other cut still counts before the first event; the skip follows it, joined with ` · `.
		const both = trace({
			historyDropped: [drop("events", 20_000, 7), drop("artifactBytes", 16 * 1024 * 1024, 5, 9)],
			historyCut: "2",
		});
		expect(shellTraceReplayNotice(both, fromStart)).toBe(
			"Replay starts after 9 events: 7 the trace journal dropped at its limit of 20,000 events, and 2 this result's preview left out · Replay skips 5 events the trace artifact dropped at its limit of 16 MiB",
		);
		// A count that reaches 2^64 - 1 reads "more than".
		const past = trace({
			historyDropped: [drop("artifactBytes", 1_000_001, MAX - 1n, 1), drop("artifactBytes", 16 * 1024 * 1024, 1, 1)],
		});
		expect(shellTraceReplayNotice(past, fromStart)).toBe(
			`Replay skips ${MORE_THAN_MAX} events the trace artifact dropped at its limits of 1,000,001 bytes (18,446,744,073,709,551,614) and 16 MiB (1)`,
		);
		const none = trace({ historyDropped: [drop("artifactBytes", 1024, 0, 3)] });
		expect(shellTraceReplayNotice(none, fromStart)).toBeUndefined();
	});

	it("from a sealed artifact's start with no head, starts after the artifact's drops and never skips", () => {
		const fromStart = { fromStart: true };
		for (const after of [0, undefined]) {
			const tiny = trace({ historyTruncated: true, historyDropped: [drop("artifactBytes", 1, 10_013, after)] });
			const notice = shellTraceReplayNotice(tiny, fromStart);
			expect(notice).toBe("Replay starts after 10,013 events the trace artifact dropped at its limit of 1 byte");
			expect(notice).not.toContain("skips");
		}
		const both = trace({
			historyDropped: [drop("events", 20_000, 7), drop("artifactBytes", 256 * 1024, 5, 0)],
		});
		expect(shellTraceReplayNotice(both, fromStart)).toBe(
			"Replay starts after 12 events: 7 the trace journal dropped at its limit of 20,000 events, and 5 the trace artifact dropped at its limit of 256 KiB",
		);
	});

	it("without fromStart, counts the artifact's drops before the first event", () => {
		const both = trace({
			historyDropped: [drop("events", 20_000, 7), drop("artifactBytes", 16 * 1024 * 1024, 5, 20_303)],
		});
		const today =
			"Replay starts after 12 events the trace journal dropped at its limits of 20,000 events (7) and 16 MiB of trace artifact (5)";
		expect(shellTraceReplayNotice(both)).toBe(today);
		expect(shellTraceReplayNotice(both, {})).toBe(today);
		expect(shellTraceReplayNotice(both, { fromStart: false })).toBe(today);
	});
});
