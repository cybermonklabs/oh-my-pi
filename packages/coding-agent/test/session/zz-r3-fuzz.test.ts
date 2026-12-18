import { describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { gatewayModelsYml } from "../helpers/anthropic-gateway";
import {
	appendRandom,
	compact,
	seeded,
	generatedDifferences,
	byReader,
	fenceHits,
	differences,
	stable,
	writeOpenFiles,
	openAndPrompt,
} from "./resume-record-sequence-fixture";

describe("resume records over generated sessions with sequences", () => {
	it("gives each reader what a full read gives, 400 seeds", () => {
		expect(byReader(generatedDifferences(400, false))).toEqual([]);
		console.log(`reads the record could not serve, by reader: ${JSON.stringify(Object.fromEntries(fenceHits))}`);
	}, 300_000);

	it("does so too with hidden memory-recall messages, 400 seeds", () => {
		expect(byReader(generatedDifferences(400, true))).toEqual([]);
		console.log(`reads the record could not serve, by reader: ${JSON.stringify(Object.fromEntries(fenceHits))}`);
	}, 300_000);

	it("does so too with Mnemopi retaining every three turns, its cursors arriving late, 400 seeds", async () => {
		using dir = TempDir.createSync("@omp-sequence-fuzz-mnemopi-");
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
			expect(byReader(generatedDifferences(400, true))).toEqual([]);
			console.log(`reads the record could not serve, by reader: ${JSON.stringify(Object.fromEntries(fenceHits))}`);
		} finally {
			resetSettingsForTest();
		}
	}, 300_000);

	it("preserves file and branch sequence order at each compaction of seed 374", () => {
		const r = seeded(374);
		const s = SessionManager.inMemory();
		s.appendModelChange("anthropic/a");
		let compared = 0;
		for (let step = 1; step <= 40; step++) {
			if (step % 15 === 0 || r.int(30) === 0) {
				const id = compact(s, r, step);
				expect(differences(s, id), `seed 374 step ${step}`).toEqual([]);
				compared++;
			} else appendRandom(s, r, step, false);
		}
		expect(compared).toBeGreaterThanOrEqual(2);
	});
});

interface PromptRead {
	appended: string[];
	messages: string;
	system: string;
	request: string;
	recordBase: string | null;
	plans: string[];
}

describe("generated sessions through the SDK", () => {
	it("opens whole and from the newest record on the leaf's path with the same first request", async () => {
		const first = Number(process.env.R3_FIRST ?? 1);
		const last = Number(process.env.R3_LAST ?? 40);
		const found: string[] = [];
		let compared = 0;
		let withPlan = 0;
		for (let seed = first; seed <= last; seed++) {
			using tempDir = TempDir.createSync("@r3-e2e-fuzz-");
			await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
			const r = seeded(seed);
			const s = SessionManager.inMemory();
			s.appendModelChange("anthropic/claude-opus-5-5");
			for (let step = 1; step <= 60; step++) {
				if (step % 15 === 0 || r.int(30) === 0) compact(s, r, step);
				else appendRandom(s, r, step, seed % 2 === 0);
			}
			const onPath = s.getBranch().findLast(entry => entry.type === "compaction");
			if (!onPath) continue;
			const files = await writeOpenFiles(tempDir.path(), s, onPath.id);
			if (!files) continue;
			let whole: PromptRead;
			let resumed: PromptRead;
			try {
				whole = await openAndPrompt(tempDir, files.full, files.plans);
			} catch (error) {
				found.push(`seed ${seed}: full open failed: ${String(error).slice(0, 300)}`);
				continue;
			}
			try {
				resumed = await openAndPrompt(tempDir, files.partial, files.plans);
			} catch (error) {
				found.push(`seed ${seed}: partial open failed: ${String(error).slice(0, 300)}`);
				continue;
			}
			compared++;
			expect(whole.recordBase, `seed ${seed}: the full SDK baseline must not use a record`).toBeNull();
			expect(resumed.recordBase, `seed ${seed}: the resumed SDK read must start from the selected record`).toBe(
				onPath.resume!.cutEntryId,
			);
			if (whole.plans.length > 0) withPlan++;
			if (stable(whole.appended) !== stable(resumed.appended)) {
				found.push(
					`seed ${seed}: appended at open: full ${stable(whole.appended).slice(0, 500)} | resumed ${stable(resumed.appended).slice(0, 500)}`,
				);
			}
			if (whole.messages !== resumed.messages) {
				let at = 0;
				while (at < whole.messages.length && whole.messages[at] === resumed.messages[at]) at++;
				found.push(
					`seed ${seed}: first request messages differ at ${at}: full …${whole.messages.slice(Math.max(0, at - 80), at + 300)} | resumed …${resumed.messages.slice(Math.max(0, at - 80), at + 300)}`,
				);
			}
			if (whole.system !== resumed.system) found.push(`seed ${seed}: first request system differs`);
			if (whole.request !== resumed.request) found.push(`seed ${seed}: first request payload differs`);
		}
		console.log(`compared ${compared} sessions (seeds ${first}-${last})`);
		expect(compared, "at least one full and resumed SDK read must be compared").toBeGreaterThan(0);
		expect(withPlan, "at least one first SDK request must include a real approved plan").toBeGreaterThan(0);
		expect(found).toEqual([]);
	}, 1_200_000);
});
