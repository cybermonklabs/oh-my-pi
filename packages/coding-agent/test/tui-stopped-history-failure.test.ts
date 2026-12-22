/**
 * Contract: the TUI answers whether it showed an error. Once it has stopped, `showError` answers `false`, and a
 * history-guard failure a TUI route then shows is not marked reported: the session's ledger sends it to the sink.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { isHistoryFailureReported } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	meetHistoryFailure,
	openFromCut,
	writeSessionReadFromItsCut,
} from "./helpers/history-failure";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

let tempDir: TempDir;

beforeAll(async () => {
	await initTheme(false);
});

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = TempDir.createSync("@omp-tui-stopped-history-failure-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
});

afterEach(() => {
	vi.restoreAllMocks();
	tempDir.removeSync();
	resetSettingsForTest();
});

describe("InteractiveMode.showError", () => {
	// If this regresses, an error shown after the TUI stopped counts as shown, so a guard failure a TUI route shows
	// then is marked reported and reaches no screen and no sink.
	it("answers true while the TUI runs and false once it stopped", async () => {
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected bundled model");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		const mode = new InteractiveMode(session, "test");
		mode.ui.requestRender = vi.fn();
		mode.ui.terminal.drainInput = async () => {};
		vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
		try {
			// `init()` sets this once the TUI has started; the test starts no terminal.
			mode.isInitialized = true;
			expect(mode.showError("shown while running")).toBe(true);
			mode.stop();
			expect(mode.showError("shown after the stop")).toBe(false);
		} finally {
			mode.stop();
			await session.dispose();
			authStorage.close();
		}
	});
});

describe("a TUI route whose showError answers false", () => {
	// If this regresses, the notice route marks a guard failure reported though the stopped TUI showed nothing.
	it.each(HISTORY_FAILURE_KINDS)(
		"leaves a %s notice to the session's ledger, which sends it to the sink",
		async kind => {
			const file = await writeSessionReadFromItsCut(tempDir.path());
			const opened = await openFromCut(file, tempDir.path());
			const sink = captureHistoryFailureSink();
			try {
				const ctx = createInteractiveModeContext({ showError: () => false });
				const controller = new EventController(ctx);
				const failure = meetHistoryFailure(kind, opened);
				await controller.handleEvent({
					type: "notice",
					level: "error",
					message: failure.message,
					source: "session",
					cause: failure,
				});
				expect(isHistoryFailureReported(failure)).toBe(false);
				opened.manager.flushHistoryFailures();
				expect(sink.reports).toEqual([{ work: expect.any(String), error: failure }]);
			} finally {
				sink.restore();
				await opened.manager.close();
			}
		},
	);
});
