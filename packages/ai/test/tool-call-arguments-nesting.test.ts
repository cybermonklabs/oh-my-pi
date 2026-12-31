import { describe, expect, it } from "bun:test";
import { MAX_ARGUMENT_LEVELS, parseToolCallArguments } from "@oh-my-pi/pi-ai/utils/tool-call-arguments";

/** Arguments of `levels` containers inside each other, the root object included. */
const nested = (levels: number): string => `{"value":${"[".repeat(levels - 1)}${"]".repeat(levels - 1)}}`;

describe("nesting of a call's arguments", () => {
	it("keeps arguments at the limit as the model wrote them", () => {
		const json = nested(MAX_ARGUMENT_LEVELS);
		expect(JSON.stringify(parseToolCallArguments(json))).toBe(json);
	});

	for (const levels of [MAX_ARGUMENT_LEVELS + 1, 20_000, 200_000]) {
		it(`refuses ${levels} levels, and what it stores can be written again`, () => {
			const args = parseToolCallArguments(nested(levels));
			expect(args).toMatchObject({ __parseError: expect.stringContaining(`more than ${MAX_ARGUMENT_LEVELS}`) });
			expect(JSON.stringify(structuredClone(args)).length).toBeLessThan(2_000);
		});
	}

	it("keeps a long flat value", () => {
		const value = "x".repeat(200_000);
		expect(parseToolCallArguments(JSON.stringify({ value }))).toEqual({ value });
	});
});
