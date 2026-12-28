import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "@oh-my-pi/pi-coding-agent/lsp/startup-events";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	LeftTranscriptWriteError,
	SessionManager,
	SessionPersistenceIndeterminateError,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteOutcomeUnknownError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { LspStartupServerInfo } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";

// A session path as long as a real one: the session directory names the working directory. The notice cuts the
// store's message at 110 columns, and a path this long fills that line.
const TYPICAL_SESSION_PATH =
	"/home/user/.omp/agent/sessions/--home-user-src-project--/2026-12-28T12-00-00-000Z_0194d6a2-7c1e-7d3a-9f00-1234567890ab.jsonl";

describe("InteractiveMode LSP startup events", () => {
	let authStorage: AuthStorage;
	let eventBus: EventBus;
	let lspServers: LspStartupServerInfo[];
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		// Prevent ProcessTerminal.start() from sending escape queries to the real
		// terminal (OSC 11, DA1, kitty protocol, cell-size).  The test only reads
		// rendered output via mode.ui.render(), so real terminal I/O is unnecessary.
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}

		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-interactive-mode-lsp-startup-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		}

		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		eventBus = new EventBus();
		lspServers = [
			{
				name: "rust-analyzer",
				status: "connecting",
				fileTypes: [".rs"],
			},
		];
		mode = new InteractiveMode(session, "test", () => {}, lspServers, undefined, eventBus);
		// This test exercises the LSP startup banner, not git branch watching.
		// Starting a real fs.watch on the repo HEAD in a parallel Bun worker is
		// enough to trigger a Bun SIGTRAP in unrelated workers during the
		// 4-worker suite reproducer, so keep the watcher out of this contract.
		vi.spyOn(mode.statusLine, "watchBranch").mockImplementation(() => {});
	});

	afterEach(async () => {
		mode?.stop();
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("stays silent on successful startup and suppresses startup warnings when quiet", async () => {
		await mode.init();

		const showStatusSpy = vi.spyOn(mode, "showStatus");
		showStatusSpy.mockClear();

		lspServers[0].status = "ready";
		const event: LspStartupEvent = {
			type: "completed",
			servers: [
				{
					name: "rust-analyzer",
					status: "ready",
					fileTypes: [".rs"],
				},
			],
		};

		eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, event);

		expect(showStatusSpy).not.toHaveBeenCalled();

		cfgStartupQuiet.set(session.settings, true);
		const showWarningSpy = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, {
			type: "failed",
			error: "rust-analyzer timed out",
		} satisfies LspStartupEvent);
		expect(showWarningSpy).not.toHaveBeenCalled();
	});

	it("surfaces a sanitized warning when session persistence fails", async () => {
		await mode.init();
		await session.sessionManager.ensureOnDisk();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const writeFailure = vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw Object.assign(new Error("ENOSPC:\tdisk full\n\u001b[31mretry later\u001b[0m"), { code: "ENOSPC" });
		});
		session.sessionManager.appendCustomEntry("persistence-failure-probe", {});

		expect(showWarning).toHaveBeenCalledTimes(1);
		const warning = showWarning.mock.calls[0]?.[0] ?? "";
		expect(warning).toContain("Session persistence failed: ENOSPC:");
		expect(warning).toContain("Unsaved entries remain in memory");
		expect(warning).not.toContain("\t");
		expect(warning).not.toContain("\n");
		expect(warning).not.toContain("\u001b");
		writeFailure.mockRestore();
		session.sessionManager.appendCustomEntry("persistence-recovery-probe", {});
	});

	it("says what a transcript a transition left lacks, with no retry promise", async () => {
		await mode.init();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		session.sessionManager.reportPersistenceError(
			new LeftTranscriptWriteError("/sessions/a/left.jsonl", 1, new Error("EACCES: permission denied")),
		);
		expect(showWarning.mock.calls.map(([warning]) => warning)).toEqual([
			"Session transcript /sessions/a/left.jsonl lacks 1 event(s) a session transition could not write there (EACCES: permission denied). Nothing retries them; the current session keeps saving.",
		]);
	});

	// If this regresses, the user reads that a batch whose write outcome is unknown stays in memory and is retried,
	// while the manager rolled it back out of memory and its next write removes it from the store if it landed.
	it("says a batch whose write outcome is unknown was not kept, may be stored, and goes at the next write", async () => {
		await mode.init();
		const manager = session.sessionManager;
		await manager.ensureOnDisk();
		await manager.flush();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const lostCommit = vi.spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValue(lost);
		const failure = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("unknown-outcome-batch", {}))
			.catch((error: unknown) => error);
		lostCommit.mockRestore();

		expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
		// What the notice says happened: the batch is rolled back out of memory.
		expect(JSON.stringify(manager.getEntries())).not.toContain("unknown-outcome-batch");
		const warnings = showWarning.mock.calls.map(([warning]) => warning);
		expect(warnings).toHaveLength(1);
		const warning = warnings[0] ?? "";
		expect(warning).toStartWith("Session persistence failed: a batch of session entries was not kept.");
		expect(warning).toContain(
			"The outcome of its write is unknown: it may or may not have reached the session store",
		);
		expect(warning).toContain("the next write removes it");
		expect(warning).toContain("The outcome of a write to the session store is unknown");
		expect(warning).not.toContain("remain in memory");
		expect(warning).not.toContain("retry");
		expect(warning).not.toContain("repair");
		// The failure flush() and close() report claims no repair: none ran.
		expect((failure as Error).message).toStartWith("Session persistence is indeterminate: no repair was attempted");
		expect((failure as Error).message).not.toContain("repair failed");
		await manager.recoverPersistenceFromCurrentState();
		expect(manager.getPersistenceFailure()).toBeUndefined();
	});

	// If this regresses, the user reads that a batch the store refused stays in memory and is retried, while the
	// manager rolled it back out of memory and no write retries it.
	it("says a batch the store refused was not kept and is not retried", async () => {
		await mode.init();
		const manager = session.sessionManager;
		await manager.ensureOnDisk();
		await manager.flush();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const refusal = new Error(`EACCES: permission denied, open '${TYPICAL_SESSION_PATH}'`);
		const refuse = vi.spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValueOnce(refusal);
		const failure = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("refused-batch", {}))
			.catch((error: unknown) => error);
		refuse.mockRestore();

		expect(failure).toBe(refusal);
		// What the notice says happened: the batch is rolled back out of memory, and the repair after it worked.
		expect(JSON.stringify(manager.getEntries())).not.toContain("refused-batch");
		expect(manager.getPersistenceFailure()).toBeUndefined();
		const warnings = showWarning.mock.calls.map(([warning]) => warning);
		expect(warnings).toHaveLength(1);
		const warning = warnings[0] ?? "";
		expect(warning).toStartWith(
			"Session persistence failed: a batch of session entries was not kept. It was removed from memory, and no write retries it. EACCES: permission denied, open '/home/user/.omp/",
		);
		// The store's message is cut to one line after the words that say what happened.
		expect(warning).toEndWith("…");
		expect(warning).not.toContain("remain in memory");
		expect(warning).not.toContain("retry on the next entry");
	});

	// If this regresses, a write outside a batch whose outcome is unknown loses its retry notice, or the notice's cut
	// of the store's message drops the words that say the outcome is unknown.
	it("keeps the retry notice for a write outside a batch whose outcome is unknown, with the outcome in the cut", async () => {
		await mode.init();
		const manager = session.sessionManager;
		await manager.ensureOnDisk();
		await manager.flush();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const lost = new SessionWriteOutcomeUnknownError(TYPICAL_SESSION_PATH, new Error("Connection closed"));
		const lostCommit = vi.spyOn(manager.getStorage(), "writeLinesAtomic").mockRejectedValue(lost);
		const failure = await manager.rewriteEntries().catch((error: unknown) => error);
		lostCommit.mockRestore();

		expect(failure).toBeInstanceOf(SessionWriteOutcomeUnknownError);
		const warnings = showWarning.mock.calls.map(([warning]) => warning);
		expect(warnings).toHaveLength(1);
		const warning = warnings[0] ?? "";
		expect(warning).toStartWith(
			"Session persistence failed: The outcome of a write to the session store is unknown:",
		);
		expect(warning).toEndWith("Unsaved entries remain in memory; persistence will retry on the next entry.");
		expect(warning).not.toContain("not kept");
		await manager.recoverPersistenceFromCurrentState();
		expect(manager.getPersistenceFailure()).toBeUndefined();
	});
});
