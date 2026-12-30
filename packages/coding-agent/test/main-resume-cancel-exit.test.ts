/**
 * The startup picker can leave long-lived handles and a SQL session lease behind.
 * Cancellation must use `postmortem.exitAfterCleanup(0)` so the cleanup callbacks,
 * including the SQL session store's lease release, run before `process.exit(0)`.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { resumeThroughCli, writeSessionFile } from "./helpers/Ucodingagen27";
import { expectNoExitPass } from "./helpers/postmortem-exit-pass";

<<<<<<< HEAD
it("exits cleanly when the startup --resume picker is cancelled instead of hanging", async () => {
	using temp = TempDir.createSync("omp-resume-cancel-");
||||||| 571236a1085b
it("exits cleanly when the startup --resume picker is cancelled instead of hanging", async () => {
	using temp = TempDir.createSync("@omp-resume-cancel-");
=======
afterEach(() => {
	vi.restoreAllMocks();
	expectNoExitPass(import.meta.file);
});

it("exits cleanly (code 0, through postmortem.exitAfterCleanup) when the startup --resume picker is cancelled instead of hanging", async () => {
	using temp = TempDir.createSync("@omp-resume-cancel-");
>>>>>>> 899836acd5f0
	await writeSessionFile(temp, "existing-session");
	const selectSession = vi.fn(async () => null);
	// The helper's process.exit sentinel still records the exit, without running the global cleanup pass.
	const cleanupExit = vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => process.exit(code));
	const { exitCodes } = await resumeThroughCli(temp, undefined, selectSession);
	expect(selectSession).toHaveBeenCalledTimes(1);
	expect(exitCodes).toEqual([0]);
	expect(cleanupExit.mock.calls).toEqual([[0]]);
}, 15_000);
