/**
 * Interactive startup of a session a resume read from its newest compaction on. `init()` reads the todo HUD's stored
 * choice and the composer prediction from the branch before the transcript replay runs, so the session reads its
 * older entries first: a walk of the branch would otherwise meet the partial-history fence at the cut and fail the
 * startup.
 */
import { expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";
import { deterministic, generateEveryKindSession, openAgentSession } from "./session/resume-tail-fixture";

it("starts the interactive mode of a session read from its newest compaction on", async () => {
	initTheme();
	resetSettingsForTest();
	using tempDir = TempDir.createSync("@omp-interactive-partial-resume-");
	const dir = tempDir.path();
	await Settings.init({ inMemory: true, cwd: dir });
	const undo = deterministic();
	const fixture = await generateEveryKindSession(dir);
	undo();
	const opened = await openAgentSession(fixture.file, dir, new FileSessionStorage());
	const term = createModeTerminal();
	const mode = new InteractiveMode(opened.session, "test", undefined, undefined, undefined, undefined, term.frame);
	try {
		expect(opened.manager.isHistoryLoaded()).toBe(false);
		// Without the read of the older entries first, init rejects here with SessionHistoryNotLoadedError ("walk a
		// branch past the newest compaction's cut"), from the todo HUD's walk of the branch.
		await mode.init();
		expect(opened.manager.isHistoryLoaded()).toBe(true);
		await mode.renderInitialMessages();
	} finally {
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await opened.close();
		resetSettingsForTest();
	}
}, 120_000);
