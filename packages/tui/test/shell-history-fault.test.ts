import { describe, expect, it } from "bun:test";
// A namespace import: a build without `shellHistoryFault` still loads this file, and its row fails on its own.
import * as shellViz from "@oh-my-pi/pi-tui/tools/shell-viz";

/** An error as the native reader throws it: a `ShellTraceError` with a `code`. */
function traceError(message: string, code: string): Error {
	return Object.assign(new Error(message), { name: "ShellTraceError", code });
}

describe("shell history faults", () => {
	it("reads the reader's TRACE_UNREADABLE code as unreadable and every other error as damage", () => {
		const fault = (error: unknown) => shellViz.shellHistoryFault(error);
		expect(
			fault(traceError("trace artifact /tmp/a.json: Too many open files (os error 24)", "TRACE_UNREADABLE")),
		).toEqual({ kind: "unreadable", error: "trace artifact /tmp/a.json: Too many open files (os error 24)" });
		expect(fault(traceError("trace index /tmp/a.index: No such file or directory", "TRACE_UNREADABLE")).kind).toBe(
			"unreadable",
		);
		const damage = "trace artifact /tmp/a.json: the event at byte 19668607 does not parse: expected value";
		expect(fault(traceError(damage, "TRACE_DAMAGED"))).toEqual({ kind: "damaged", damage });
		expect(fault("trace artifact ended at event 3 of 9")).toEqual({
			kind: "damaged",
			damage: "trace artifact ended at event 3 of 9",
		});
	});

	it("never reads the message: OS-error text in a file name with no unreadable code is damage", () => {
		const fault = (error: unknown) => shellViz.shellHistoryFault(error);
		const named = "trace artifact /tmp/inbox (os error 2).json: the trailer does not end with `}`";
		expect(fault(traceError(named, "TRACE_DAMAGED"))).toEqual({ kind: "damaged", damage: named });
		expect(fault(new Error("trace artifact /tmp/a.json: Too many open files (os error 24)")).kind).toBe("damaged");
	});
});
