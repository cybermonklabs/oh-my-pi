import { describe, expect, it } from "bun:test";
// A namespace import: a build without `shellHistoryFault` still loads this file, and its row fails on its own.
import * as shellViz from "@oh-my-pi/pi-tui/tools/shell-viz";

describe("shell history faults", () => {
	it("reads an OS error as unreadable and every other reader error as damage", () => {
		const fault = (error: unknown) => shellViz.shellHistoryFault(error);
		expect(fault(new Error("trace artifact /tmp/a.json: Too many open files (os error 24)"))).toEqual({
			kind: "unreadable",
			error: "trace artifact /tmp/a.json: Too many open files (os error 24)",
		});
		expect(fault(new Error("trace index /tmp/a.index: No such file or directory (os error 2)")).kind).toBe(
			"unreadable",
		);
		const damage = "trace artifact /tmp/a.json: the event at byte 19668607 does not parse: expected value";
		expect(fault(new Error(damage))).toEqual({ kind: "damaged", damage });
		expect(fault("trace artifact ended at event 3 of 9")).toEqual({
			kind: "damaged",
			damage: "trace artifact ended at event 3 of 9",
		});
	});
});
