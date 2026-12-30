import { describe, expect, it } from "bun:test";
import { claudeOutputSuffix } from "@oh-my-pi/pi-coding-agent/cli/claude-trace-cli";

describe("claude-trace capture failure output", () => {
	// Failure mode: a capture failure quotes a short PTY output as all that Claude wrote.
	it("marks the PTY output when the PTY dropped part of it", () => {
		expect(claudeOutputSuffix("partial", true)).toBe(
			"\n\nClaude output:\npartial\n[omp: part of the PTY output was dropped]",
		);
		expect(claudeOutputSuffix("", true)).toBe("\n\nClaude output:\n\n[omp: part of the PTY output was dropped]");
	});

	it("quotes the PTY output alone when the PTY dropped nothing", () => {
		expect(claudeOutputSuffix("whole", false)).toBe("\n\nClaude output:\nwhole");
		expect(claudeOutputSuffix("  ", false)).toBe("");
	});
});
