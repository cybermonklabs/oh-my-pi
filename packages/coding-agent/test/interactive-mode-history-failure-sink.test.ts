/**
 * Contract: while the TUI runs, a history-guard failure whose owner has ended (a subagent's, a disposed session's, one
 * no route delivered) shows as an error in the TUI instead of a stderr line under it; once the TUI stops, the earlier
 * sink gets it again.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	cfgMarketplaceAutoUpdate,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { getProjectDir, setProjectDir, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import * as utils from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	HISTORY_FAILURE_LABELS,
	meetHistoryFailure,
	openFromCut,
	writeSessionReadFromItsCut,
} from "./helpers/history-failure";
import { createTestSession, type TestSessionContext } from "./utilities";

let fixtureDir: TempDir;
let fixtureFile: string;

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-tui-history-sink-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	return () => fixtureDir.remove();
});

describe("the TUI's history-failure sink", () => {
	let tmp: string;
	let originalProject: string;
	let testSession: TestSessionContext | undefined;
	let mode: InteractiveMode | undefined;

	beforeEach(async () => {
		tmp = path.join(os.tmpdir(), `omp-tui-history-sink-${Snowflake.next()}`);
		await fs.mkdir(tmp, { recursive: true });
		originalProject = getProjectDir();
		setProjectDir(tmp);
		spyOn(utils, "getConfigRootDir").mockReturnValue(tmp);
		resetSettingsForTest();
		await initTheme();
		await Settings.init({ inMemory: true, cwd: tmp });
	});

	afterEach(async () => {
		mode?.stop();
		mode = undefined;
		if (testSession) {
			await testSession.cleanup();
			testSession = undefined;
		}
		vi.restoreAllMocks();
		resetSettingsForTest();
		setProjectDir(originalProject);
		AgentStorage.close();
		HistoryStorage.close();
		closeSessionIndex();
		closeModelCache();
		await fs.rm(tmp, { recursive: true, force: true });
	});

	async function startMode(): Promise<InteractiveMode> {
		testSession = await createTestSession();
		cfgStartupCheckUpdate.override(testSession.session.settings, false);
		cfgStartupChangelogMode.override(testSession.session.settings, "hidden");
		cfgStartupSetupWizard.override(testSession.session.settings, false);
		cfgStartupShowSplash.override(testSession.session.settings, false);
		cfgMarketplaceAutoUpdate.override(testSession.session.settings, "off");
		const started = new InteractiveMode(
			testSession.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			new Composer({ terminal: new VirtualTerminal(200, 60) }),
		);
		mode = started;
		spyOn(started.statusLine, "watchBranch").mockImplementation(() => {});
		await started.init({ suppressWelcomeIntro: true });
		return started;
	}

	// If this regresses, a failure whose owner ended prints on stderr under the TUI, or reaches no one.
	it.each(HISTORY_FAILURE_KINDS)("shows a %s no route delivered as a TUI error until the TUI stops", async kind => {
		const earlier = captureHistoryFailureSink();
		const opened = await openFromCut(fixtureFile, fixtureDir.path());
		try {
			const started = await startMode();
			const showError = spyOn(started, "showError");
			const shown = meetHistoryFailure(kind, opened);
			opened.manager.flushHistoryFailures();

			expect(showError.mock.calls).toEqual([
				[`Session ${opened.manager.getSessionId()}: ${HISTORY_FAILURE_LABELS[kind]} failed: ${shown.message}`],
			]);
			expect(earlier.reports).toEqual([]);

			started.stop();
			mode = undefined;
			const afterStop = meetHistoryFailure(kind, opened);
			opened.manager.flushHistoryFailures();
			expect(showError).toHaveBeenCalledTimes(1);
			expect(earlier.reports).toEqual([
				{ work: expect.stringContaining(HISTORY_FAILURE_LABELS[kind]), error: afterStop },
			]);
		} finally {
			earlier.restore();
			await opened.manager.close();
		}
	});
});
