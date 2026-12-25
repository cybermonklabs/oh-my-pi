import { describe, expect, it } from "bun:test";
import { generatedDifferences, fenceHits } from "./resume-record-generated-fixture";

describe("resume records over generated sessions", () => {
	it("gives each reader what a full read gives and builds the same record on the previous one, 400 seeds", () => {
		expect(generatedDifferences(400, false)).toEqual([]);
		console.log(`reads the record could not serve, by reader: ${JSON.stringify(Object.fromEntries(fenceHits))}`);
	}, 120_000);

	it("does so too when hidden memory-recall messages repeat the text of a recall, 400 seeds", () => {
		expect(generatedDifferences(400, true)).toEqual([]);
		console.log(`reads the record could not serve, by reader: ${JSON.stringify(Object.fromEntries(fenceHits))}`);
	}, 120_000);
});
