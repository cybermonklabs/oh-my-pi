import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { resumeThroughCli, writeSessionFile } from "./helpers/Ucodingagen27";
import { expectNoExitPass } from "./helpers/postmortem-exit-pass";

afterEach(() => {
	vi.restoreAllMocks();
	expectNoExitPass(import.meta.file);
});

describe("--resume <path> (#13928)", () => {
	it("reports a missing path with nonzero exit and does not create it", async () => {
		using temp = TempDir.createSync("@omp-resume-missing-");
		const missing = temp.join("ghost.jsonl");
		// Keep the helper's process.exit sentinel, but never run the process-wide cleanup pass in this test.
		const cleanupExit = vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => process.exit(code));
		const { exitCodes, stderr } = await resumeThroughCli(temp, missing);
		expect(exitCodes).toEqual([1]);
		expect(cleanupExit.mock.calls).toEqual([[1]]);
		expect(stderr).toContain(missing);
		expect(stderr).toContain("not found");
		expect(await Bun.file(missing).exists()).toBe(false);
	}, 20_000);

	it("restores the existing file and its prior turn", async () => {
		using temp = TempDir.createSync("@omp-resume-existing-");
		const file = await writeSessionFile(temp, "019ea530-0000-7000-0000-000000000000");
		const parsed = parseArgs(["--resume", file]);
		parsed.sessionDir = temp.path();
		const manager = await createSessionManager(parsed, temp.path(), Settings.isolated());
		if (!manager) throw new Error("expected resumed session");
		try {
			expect(manager.getSessionFile()).toBe(file);
			expect(manager.getEntries().map(entry => entry.type)).toEqual(["message"]);
		} finally {
			await manager.close();
		}
	});
});
