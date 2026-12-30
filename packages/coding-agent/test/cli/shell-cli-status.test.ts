import { describe, expect, it } from "bun:test";
import { shellCliStatus } from "@oh-my-pi/pi-coding-agent/cli/shell-cli";

const DROPPED = "Output incomplete: delivery stalled and part of the output was dropped.";

describe("omp shell status lines", () => {
	// Failure mode: `omp shell` prints a short output as if it were all the command wrote.
	it("says the output was incomplete when the shell dropped part of it", () => {
		expect(shellCliStatus({ exitCode: 0, cancelled: false, timedOut: false, outputDropped: true })).toEqual([
			DROPPED,
		]);
		expect(shellCliStatus({ cancelled: true, timedOut: true, outputDropped: true })).toEqual([
			"Command timed out.",
			DROPPED,
		]);
	});

	it("prints only how the command ended when the shell dropped nothing", () => {
		expect(shellCliStatus({ exitCode: 0, cancelled: false, timedOut: false })).toEqual([]);
		expect(shellCliStatus({ cancelled: true, timedOut: true })).toEqual(["Command timed out."]);
		expect(shellCliStatus({ exitCode: 2, cancelled: false, timedOut: false })).toEqual(["Exit code: 2"]);
	});
});
