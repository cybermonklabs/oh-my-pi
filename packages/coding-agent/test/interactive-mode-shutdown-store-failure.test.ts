import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as exportHtml from "@oh-my-pi/pi-coding-agent/export/html";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import * as openModule from "@oh-my-pi/pi-coding-agent/utils/open";
import * as natives from "@oh-my-pi/pi-natives";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	assistant,
	type FullDisk,
	heldIds,
	installFullDisk,
	storedIds,
	until,
} from "./helpers/refusing-session-stores";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

// Regression coverage for #12238: when the session store keeps failing, dispose() rejects.
// shutdown() used to swallow the error and never exit, so every Ctrl+C repeated the failure.
// The escape hatch is a second Ctrl+C that exits without writing the session log, reachable
// with a SINGLE press after the error (not the double-tap gate).
//
// The failure comes from the REAL persistence path: a file-backed session materializes its
// file, then its directory is replaced by a regular file so every real write fails. An entry
// the store never accepted makes the real dispose()/close() reject into shutdown().
describe("InteractiveMode shutdown when the session store keeps failing (#12238)", () => {
	const BLOCKER = "not a directory\n";
	let h: ModeHarness;
	let mode: InteractiveMode;
	let sessionDir: string;
	let quitSpy: Mock<typeof postmortem.quit>;
	let quitCalled: PromiseWithResolvers<void>;
	let exitSpy: Mock<typeof postmortem.exitProcess>;
	let disposeSpy: Mock<ModeHarness["session"]["dispose"]>;
	let showErrorSpy: Mock<InteractiveMode["showError"]>;

	beforeEach(async () => {
		h = await createModeHarness({ sessionManager: dir => SessionManager.create(dir, path.join(dir, "sessions")) });
		mode = h.mode;
		const manager = h.session.sessionManager;
		manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("yo"));
		await manager.ensureOnDisk();
		sessionDir = path.dirname(manager.getSessionFile()!);
		await fs.rm(sessionDir, { recursive: true, force: true });
		await Bun.write(sessionDir, BLOCKER);

		// A failed full-body rewrite latches the error but does not fail close() if every entry was saved.
		// Append an entry the broken store refuses so close() must reject. Do not rely on dispose()'s
		// session-exit entry: another test may have already run postmortem's exit pass, causing the exit
		// recorder to run during session construction.
		await manager.rewriteEntries().catch(() => undefined);
		manager.appendMessage({ role: "user", content: "the store refuses this", timestamp: Date.now() });
		await manager.flush().catch(() => undefined);

		quitCalled = Promise.withResolvers<void>();
		quitSpy = vi.spyOn(postmortem, "quit").mockImplementation(async () => {
			quitCalled.resolve();
		});
		exitSpy = vi.spyOn(postmortem, "exitProcess").mockImplementation(() => undefined as never);
		disposeSpy = vi.spyOn(h.session, "dispose");
		showErrorSpy = vi.spyOn(mode, "showError").mockImplementation(() => {});
	});

	afterEach(() => {
		// The failed close skips the mode's teardown (the process quits); release it here.
		mode.stop();
		h.term.dispose();
		vi.restoreAllMocks();
		h.authStorage.close();
		h.tempDir.removeSync();
		resetSettingsForTest();
	});

	/** The escape hatch quit once, never re-ran the doomed teardown, and left the failed store as it was. */
	const expectEscaped = async () => {
		expect(quitSpy).toHaveBeenCalledTimes(1);
		expect(exitSpy).not.toHaveBeenCalled();
		expect(disposeSpy).toHaveBeenCalledTimes(1);
		expect(await Bun.file(sessionDir).text()).toBe(BLOCKER);
	};

	it("surfaces the store failure on the first attempt and exits without writing on the second", async () => {
		await mode.shutdown();

		const disposeError = await (disposeSpy.mock.results[0]!.value as Promise<void>).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(disposeError).toBeInstanceOf(Error);
		const message = showErrorSpy.mock.calls.map(call => String(call[0])).join("\n");
		expect(message).toContain("Could not close session");
		expect(message).toContain((disposeError as Error).message);
		expect(quitSpy).not.toHaveBeenCalled();
		// The latch is cleared so a second Ctrl+C can re-enter shutdown().
		expect(mode.isShuttingDown).toBe(false);
		expect(mode.teardownFailed).toBe(true);

		await mode.shutdown();
		await expectEscaped();
	});

	it("after a failed close, /export snapshots the whole session and /dump finds it", async () => {
		// The TUI stays open after a failed close, so its user can still save the session the store
		// did not take: the close must keep the conversation in memory.
		h.session.agent.replaceMessages([
			{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() },
			createAssistantMessage("yo"),
		]);
		const ids = h.session.sessionManager.getEntries().map(entry => entry.id);
		expect(ids.length).toBeGreaterThanOrEqual(2);
		await mode.shutdown();
		expect(mode.teardownFailed).toBe(true);

		vi.spyOn(openModule, "openPath").mockImplementation(() => {});
		const statusSpy = vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		const output = path.join(h.dir, "exported.html");
		const errorsBefore = showErrorSpy.mock.calls.length;
		// What the export would write, from the export's own snapshot of the session (buildSessionData).
		// The page itself is not written: a source checkout's export viewer is not built in a test tree,
		// and the module keeps the page it builds for the whole process.
		let exported: { entries: Array<{ id: string }> } | undefined;
		vi.spyOn(exportHtml, "exportSessionToHtml").mockImplementation(async (sm, state, options) => {
			exported = exportHtml.buildSessionData(sm, state);
			return typeof options === "object" && options.outputPath ? options.outputPath : output;
		});
		await mode.handleExportCommand(`/export ${output}`);
		expect(showErrorSpy.mock.calls.slice(errorsBefore).map((call: unknown[]) => String(call[0]))).toEqual([]);
		expect(statusSpy.mock.calls.map((call: unknown[]) => String(call[0]))).toContain(
			`Session exported to: ${output}`,
		);
		expect(exported?.entries.map(entry => entry.id).slice(0, ids.length)).toEqual(ids);

		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		// The real request dump writes an omp-llm-request-*.json to the system temporary directory.
		const dump = vi.spyOn(h.session, "dumpLlmRequestToTmpDir");
		try {
			await mode.handleDumpCommand();
		} finally {
			const sidecar = await (dump.mock.results[0]?.value as Promise<string | undefined> | undefined);
			if (sidecar) await fs.rm(sidecar, { force: true });
		}
		const errors = showErrorSpy.mock.calls.map((call: unknown[]) => String(call[0]));
		expect(errors).not.toContain("No messages to dump yet.");
		expect(copy).toHaveBeenCalledTimes(1);
		const dumped = String(copy.mock.calls[0]?.[0]);
		expect(dumped).toContain("hi");
		expect(dumped).toContain("yo");
	});

	it.each([
		["shutdown", (m: InteractiveMode) => m.shutdown()],
		["restart", (m: InteractiveMode) => m.restart()],
	] as const)("a failed %s arms a single-Ctrl+C escape hatch", async (_name, fail) => {
		// Guard both replacement paths so an unexpected relaunch fails the test instead of
		// replacing this process or starting a child on its stdio.
		const exec = vi.spyOn(natives, "execReplace").mockImplementation(() => undefined as never);
		const spawn = vi.spyOn(Bun, "spawn").mockReturnValue({ exited: Promise.resolve(0) } as never);
		const cleanup = vi.spyOn(postmortem, "cleanup").mockResolvedValue();
		const drain = vi.spyOn(postmortem, "drainStdout").mockResolvedValue();

		await fail(mode);
		expect(exec).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
		expect(cleanup).not.toHaveBeenCalled();
		expect(drain).not.toHaveBeenCalled();
		expect(mode.teardownFailed).toBe(true);
		quitSpy.mockClear();

		// One press long after the original gesture: the 500ms double-tap gate would normally just clear the editor.
		mode.lastSigintTime = 0;
		mode.handleCtrlC();
		await quitCalled.promise;
		await expectEscaped();
	});

	it("bypasses a guarded process.exit after cleanup", async () => {
		await mode.shutdown();
		quitSpy.mockRejectedValueOnce(new Error("process.exit is guarded"));

		await mode.shutdown();

		expect(quitSpy).toHaveBeenCalledTimes(1);
		expect(exitSpy).toHaveBeenCalledTimes(1);
		expect(disposeSpy).toHaveBeenCalledTimes(1);
	});
});

/**
 * A close the store refused for an outage is held: the session manager keeps the transcript and sends it
 * once another session's write lands on the same store. The TUI stays open after that failed close, so the
 * end of the hold must leave the transcript in memory too: `/export` still snapshots every entry.
 */
describe("InteractiveMode after a close the store refused for an outage", () => {
	let h: ModeHarness | undefined;

	afterEach(() => {
		h?.mode.stop();
		h?.term.dispose();
		vi.restoreAllMocks();
		h?.authStorage.close();
		h?.tempDir.removeSync();
		h = undefined;
		resetSettingsForTest();
	});

	it("after the held send lands, /export still snapshots every entry", async () => {
		let disk!: FullDisk;
		h = await createModeHarness({
			sessionManager: dir => {
				const sessionDir = path.join(dir, "sessions");
				// ENOSPC under the session directory while `full` is set: an outage, so the close is held.
				disk = installFullDisk(fpath => fpath.startsWith(sessionDir + path.sep), false);
				return SessionManager.create(dir, sessionDir);
			},
		});
		const mode = h.mode;
		const sessionManager = h.session.sessionManager;
		vi.spyOn(postmortem, "quit").mockImplementation(async () => {});
		vi.spyOn(postmortem, "exitProcess").mockImplementation(() => undefined as never);
		const showError = vi.spyOn(mode, "showError").mockImplementation(() => {});

		sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
		sessionManager.appendMessage(assistant("the stored answer"));
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		disk.full = true;
		sessionManager.appendMessage(assistant("the refused answer"));
		const file = sessionManager.getSessionFile() as string;
		const held = heldIds(sessionManager);

		await mode.shutdown();
		expect(mode.teardownFailed).toBe(true);
		expect(disk.refused).toBeGreaterThan(0);
		expect(sessionManager.holdsTranscript()).toBe(true);

		// Another session's write lands on the same store and sends the held transcript.
		disk.full = false;
		const other = SessionManager.create(h.dir, path.join(h.dir, "other"));
		other.appendMessage(assistant("another session's write lands"));
		await other.close();
		await until(() => !sessionManager.holdsTranscript(), "the held send");
		expect(storedIds(await fs.readFile(file, "utf8")).slice(0, held.length)).toEqual(held);

		vi.spyOn(openModule, "openPath").mockImplementation(() => {});
		const status = vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		const output = path.join(h.dir, "exported.html");
		let exported: { entries: Array<{ id: string }> } | undefined;
		vi.spyOn(exportHtml, "exportSessionToHtml").mockImplementation(async (sm, state, options) => {
			exported = exportHtml.buildSessionData(sm, state);
			return typeof options === "object" && options.outputPath ? options.outputPath : output;
		});
		const errorsBefore = showError.mock.calls.length;
		await mode.handleExportCommand(`/export ${output}`);
		expect(showError.mock.calls.slice(errorsBefore).map((call: unknown[]) => String(call[0]))).toEqual([]);
		expect(status.mock.calls.map((call: unknown[]) => String(call[0]))).toContain(`Session exported to: ${output}`);
		expect(exported?.entries.map(entry => entry.id).slice(0, held.length - 1)).toEqual(held.slice(1));
	});
});
