import { afterEach, describe, expect, it, vi } from "bun:test";
import * as piNatives from "@oh-my-pi/pi-natives";
import { executeJsonQuery, parseJsonSelector } from "@oh-my-pi/pi-coding-agent/tools/read-json";

/** Stubs the embedded shell's run of jq: it writes `1` and ends with `result`. */
function stubJq(result: piNatives.ShellRunResult) {
	return vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
		onChunk?.(null, "1\n");
		return Promise.resolve(result);
	});
}

describe("JSON query output the shell dropped", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const selector = () => {
		const parsed = parseJsonSelector("q=.");
		if (!parsed) throw new Error("the selector did not parse");
		return parsed;
	};

	// Failure mode: a query whose output the shell dropped returns the part that arrived as the whole result.
	it("refuses a query whose output the shell dropped", async () => {
		const run = stubJq({ exitCode: 0, cancelled: false, timedOut: false, outputDropped: true });
		await expect(executeJsonQuery("data.json", selector())).rejects.toThrow(
			"JSON query output was incomplete: delivery stalled and part of the output was dropped",
		);
		expect(run).toHaveBeenCalled();
	});

	it("returns a query's output when the shell dropped nothing", async () => {
		const run = stubJq({ exitCode: 0, cancelled: false, timedOut: false });
		expect(await executeJsonQuery("data.json", selector())).toBe("1");
		expect(run).toHaveBeenCalled();
	});
});
