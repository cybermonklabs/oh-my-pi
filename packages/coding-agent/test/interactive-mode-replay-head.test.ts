import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { coldDirIn } from "./helpers/account-id";
import { assistantMessage } from "./helpers/agent-session-setup";
import { pressKey, transcriptText } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

function forceColdStoreFallback(dir: string): void {
	const coldDir = coldDirIn(dir);
	fs.mkdirSync(coldDir);
	fs.chmodSync(coldDir, 0o755);
	spyOn(os, "tmpdir").mockReturnValue(dir);
}

function countColdStoreWarnings(text: string): number {
	const normalized = text.replace(/\s+/g, " ");
	return normalized.split("Older session entries will use a file in a fresh private temporary directory").length - 1;
}

/**
 * A rewind (or `/tree` jump) replays the transcript and clears terminal history. The welcome card
 * and the header lines under it are not session messages, so the replay must keep them on top
 * instead of dropping them with the old transcript.
 */
describe("InteractiveMode transcript replay", () => {
	const h = useModeHarness({
		terminal: { rows: 60, version: "9.9.9", settings: Settings.isolated({ "startup.quiet": false }) },
	});

	it("keeps the welcome card and config warnings above a history-clearing replay", async () => {
		const { session, term } = h;
		session.configWarnings.push("theme.dark names a missing theme");
		const mode = new InteractiveMode(session, "9.9.9", undefined, undefined, undefined, undefined, term.frame);
		try {
			await mode.init();
			session.sessionManager.appendMessage({ role: "user", content: "kept prompt", timestamp: Date.now() });
			await mode.renderInitialMessages({ clearTerminalHistory: true });
			await term.settle();
		} finally {
			mode.stop();
		}

		const shown = term.text();
		const welcome = shown.indexOf("v9.9.9");
		const warning = shown.indexOf("Warning: theme.dark names a missing theme");
		expect(welcome).toBeGreaterThanOrEqual(0);
		expect(warning).toBeGreaterThan(welcome);
		expect(shown.indexOf("kept prompt")).toBeGreaterThan(warning);
	});

	it.skipIf(process.getuid === undefined).each([false, true])(
		"shows the cold store warning once after /resume replaces the transcript (intermediate replay: %s)",
		async intermediateReplay => {
			const { dir, mode, term } = h;
			const target = SessionManager.create(dir, dir);
			target.appendMessage({ role: "user", content: "older body ".repeat(4096), timestamp: Date.now() });
			const kept = target.appendMessage({ role: "user", content: "resumed prompt", timestamp: Date.now() });
			target.appendCompaction("compacted history", undefined, kept, 1024);
			await target.ensureOnDisk();
			const targetPath = target.getSessionFile()!;
			await target.close();
			await mode.init();
			await mode.renderInitialMessages();
			if (intermediateReplay) {
				// Returning from a focused view can replay the main transcript before the selector's final replay.
				const unfocus = mode.unfocusSession.bind(mode);
				spyOn(mode, "unfocusSession").mockImplementation(async () => {
					await unfocus();
					await mode.renderInitialMessages({ clearTerminalHistory: true });
				});
			}

			fs.mkdirSync(coldDirIn(dir));
			fs.chmodSync(coldDirIn(dir), 0o755);
			spyOn(os, "tmpdir").mockReturnValue(dir);
			await mode.handleResumeSession(targetPath);
			await term.settle();

			expect(term.text()).toContain("resumed prompt");
			const notices = term
				.text()
				.replace(/\s+/g, " ")
				.match(/Older session entries will use a file in a fresh private temporary directory/g);
			expect(notices?.length ?? 0).toBe(1);
		},
		30_000,
	);

	it.skipIf(process.getuid === undefined)(
		"still shows a live cold store warning after a failed /resume rolls back",
		async () => {
			const { dir, mode, session, term } = h;
			const target = SessionManager.create(dir, dir);
			target.appendModelChange("missing-provider/missing-model", "default");
			target.appendMessage({ role: "user", content: "unavailable session", timestamp: Date.now() });
			await target.ensureOnDisk();
			const targetPath = target.getSessionFile()!;
			await target.close();
			await mode.init();
			await mode.renderInitialMessages();
			await expect(mode.handleResumeSession(targetPath)).rejects.toThrow("missing-provider/missing-model");

			fs.mkdirSync(coldDirIn(dir));
			fs.chmodSync(coldDirIn(dir), 0o755);
			spyOn(os, "tmpdir").mockReturnValue(dir);
			const source = session.sessionManager;
			source.appendMessage({ role: "user", content: "older body ".repeat(4096), timestamp: Date.now() });
			const kept = source.appendMessage({ role: "user", content: "current prompt", timestamp: Date.now() });
			source.appendCompaction("compacted history", undefined, kept, 1024);
			source.buildSessionContext();
			await term.settle();

			expect(source.coldStoreStats()).toMatchObject({ storeBacking: "fallback" });
			expect(term.text().replace(/\s+/g, " ")).toContain(
				"Older session entries will use a file in a fresh private temporary directory",
			);
		},
		30_000,
	);

	it.skipIf(process.getuid === undefined)(
		"omits a cold-store warning from a rolled-back resume target",
		async () => {
			const { dir, mode, session, term } = h;
			const source = session.sessionManager;
			const sourceId = source.getSessionId();
			source.appendMessage({ role: "user", content: "source prompt", timestamp: 1 });
			const target = SessionManager.create(dir, dir);
			target.appendModelChange("missing-provider/missing-model", "default");
			target.appendMessage({ role: "user", content: "older body ".repeat(4096), timestamp: 2 });
			const kept = target.appendMessage({ role: "user", content: "target prompt", timestamp: 3 });
			target.appendCompaction("compacted history", undefined, kept, 1024);
			await target.ensureOnDisk();
			const targetPath = target.getSessionFile()!;
			await target.close();
			await mode.init();
			await mode.renderInitialMessages();
			await term.waitFor(() => term.text().includes("source prompt"));

			forceColdStoreFallback(dir);
			const fallbacks: string[] = [];
			const unsubscribe = source.onPersistenceNotice(
				notice => {
					if (notice.reason === "cold-store") fallbacks.push(notice.backing);
				},
				{ includeColdStore: true },
			);
			try {
				await expect(mode.handleResumeSession(targetPath)).rejects.toThrow("missing-provider/missing-model");
				expect(fallbacks).toEqual(["fallback"]);
				expect(source.getSessionId()).toBe(sourceId);
				expect(source.coldStoreStats().storeBacking).toBeNull();
				const shown = transcriptText(mode.shell);
				expect(shown).toContain("source prompt");
				expect(countColdStoreWarnings(shown)).toBe(0);
			} finally {
				unsubscribe();
			}
		},
		30_000,
	);

	it.skipIf(process.getuid === undefined)(
		"shows the cold store warning once after /tree switches to a compacted sibling",
		async () => {
			const { dir, mode, session, term } = h;
			const manager = session.sessionManager;
			manager.appendMessage({ role: "user", content: "older body ".repeat(4096), timestamp: 1 });
			const fork = manager.appendMessage(assistantMessage("shared answer", { timestamp: 2 }));
			manager.appendMessage({ role: "user", content: "first approach", timestamp: 3 });
			const active = manager.appendMessage(assistantMessage("first answer", { timestamp: 4 }));
			await mode.init();
			await mode.renderInitialMessages();

			forceColdStoreFallback(dir);
			manager.branch(fork);
			const kept = manager.appendMessage({ role: "user", content: "second approach", timestamp: 5 });
			manager.appendCompaction("compacted history", undefined, kept, 1024);
			const sibling = manager.appendMessage(assistantMessage("alternate answer", { timestamp: 6 }));
			manager.branch(active);

			const jump = async (query: string, answer: string) => {
				await executeBuiltinSlashCommand("/tree", { ctx: mode });
				expect(mode.editorAreaDialogOpen()).toBe(true);
				pressKey(mode.shell, "alt+d");
				for (const key of query) pressKey(mode.shell, key);
				pressKey(mode.shell, "enter");
				await term.waitFor(() => !mode.editorAreaDialogOpen());
				await term.waitFor(() => term.text().includes(answer));
				await term.settle();
			};
			expect(manager.coldStoreStats().storeBacking).toBeNull();
			await jump("alternate", "alternate answer");

			expect(manager.getLeafId()).toBe(sibling);
			expect(manager.coldStoreStats().storeBacking).toBe("fallback");
			expect(term.text()).toContain("alternate answer");
			expect(countColdStoreWarnings(term.text())).toBe(1);

			await jump("first answer", "first answer");
			expect(manager.getLeafId()).toBe(active);
			expect(countColdStoreWarnings(term.text())).toBe(1);
		},
		30_000,
	);

	it.skipIf(process.getuid === undefined).each([
		["full replay, first warning", true, false],
		["full replay, existing warning", true, true],
		["in-place cut, existing warning", false, true],
	] as const)(
		"shows the cold store warning once after rewind (%s)",
		async (_scenario, fullReplay, alreadyShown) => {
			const { dir, mode, session, term } = h;
			const manager = session.sessionManager;
			const olderPrompt = "Prompt before compaction";
			manager.appendMessage({
				role: "user",
				content: `${olderPrompt}\n${"older body ".repeat(4096)}`,
				timestamp: 1,
			});
			manager.appendMessage(assistantMessage("older answer", { timestamp: 2 }));
			const kept = manager.appendMessage({ role: "user", content: "kept prompt", timestamp: 3 });
			manager.appendMessage(assistantMessage("kept answer", { timestamp: 4 }));
			await mode.init();
			await mode.renderInitialMessages();
			await term.waitFor(() => term.text().includes(olderPrompt));
			await term.settle();
			expect(term.text()).toContain(olderPrompt);

			forceColdStoreFallback(dir);
			const compaction = manager.appendCompaction("compacted history", undefined, kept, 1024);
			const draft = "rewound prompt";
			// A prelude is removed with the next prompt and forces a full replay.
			if (fullReplay) {
				manager.appendCustomMessageEntry("ultrathink-notice", "think harder", false, undefined, "user", 5);
			}
			const target = manager.appendMessage({ role: "user", content: draft, timestamp: 5 });
			manager.appendMessage(assistantMessage("discarded answer", { timestamp: 6 }));
			if (alreadyShown) {
				await mode.renderInitialMessages();
				expect(manager.coldStoreStats().storeBacking).toBe("fallback");
				await term.waitFor(() => {
					const text = term.text();
					return text.includes("discarded answer") && countColdStoreWarnings(text) > 0;
				});
				await term.settle();
				expect(countColdStoreWarnings(term.text())).toBe(1);
			}
			const replay = spyOn(mode, "renderInitialMessages");

			await mode.showUserMessageSelector({ startAt: target });
			expect(mode.shell.overlays.open()).toBe(true);
			expect(manager.coldStoreStats().storeBacking).toBe(alreadyShown ? "fallback" : null);
			pressKey(mode.shell, "enter");
			await term.waitFor(() => !mode.shell.overlays.open());
			await term.waitFor(() => {
				const text = term.text();
				return !text.includes("discarded answer") && countColdStoreWarnings(text) > 0;
			});
			await term.settle();

			expect(manager.getLeafId()).toBe(compaction);
			expect(manager.coldStoreStats().storeBacking).toBe("fallback");
			expect(mode.composer.text()).toBe(draft);
			expect(term.text()).not.toContain(olderPrompt);
			expect(replay).toHaveBeenCalledTimes(fullReplay ? 1 : 0);
			expect(countColdStoreWarnings(term.text())).toBe(1);
		},
		30_000,
	);
});
