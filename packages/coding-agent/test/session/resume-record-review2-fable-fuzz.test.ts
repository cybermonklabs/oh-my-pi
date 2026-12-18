import { describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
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

	it("does so too with Mnemopi retaining every three turns, its cursors arriving late, 400 seeds", async () => {
		using dir = TempDir.createSync("@omp-fable-fuzz-mnemopi-");
		// The other memory windows are narrowed below the Mnemopi window, so that window decides what a record keeps.
		await Settings.init({
			agentDir: dir.path(),
			inMemory: true,
			overrides: {
				"memory.backend": "mnemopi",
				"mnemopi.retainEveryNTurns": 3,
				"mnemopi.recallContextTurns": 1,
				"hindsight.retainEveryNTurns": 1,
				"hindsight.retainOverlapTurns": 0,
			},
		});
		try {
			expect(generatedDifferences(400, true)).toEqual([]);
			console.log(`reads the record could not serve, by reader: ${JSON.stringify(Object.fromEntries(fenceHits))}`);
		} finally {
			resetSettingsForTest();
		}
	}, 120_000);
});
