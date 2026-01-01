import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { createMode, surfaceOf, writeTarget } from "../../helpers/interactive-transition-mode";

beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("InteractiveMode.handleResumeSession outer preflight flush", () => {
	it("aborts before disposing controllers or resetting observers when flush fails", async () => {
		const { mode, cleanup } = await createMode({ flushFails: true });
		try {
			const resetSpy = vi.spyOn(mode, "resetObserverRegistry");
			const switchSpy = vi.spyOn(mode.session, "switchSession").mockResolvedValue(true);
			const showErrorSpy = vi.spyOn(mode, "showError");

			await mode.handleResumeSession("/tmp/some-session.jsonl");

			expect(mode.settings.flush).toHaveBeenCalled();
			expect(showErrorSpy).toHaveBeenCalledWith(expect.stringContaining("disk full"));
			expect(resetSpy).not.toHaveBeenCalled();
			expect(switchSpy).not.toHaveBeenCalled();
		} finally {
			await cleanup();
		}
	});
});

describe("/resume <id> switch failures", () => {
	it("reports a session whose saved model cannot be restored and keeps the current one", async () => {
		const { mode, session, cleanup } = await createMode();
		try {
			const previousFile = session.sessionFile;
			const cwd = session.sessionManager.getCwd();
			const timestamp = "2026-06-01T00:00:00.000Z";
			await Bun.write(
				path.join(session.sessionManager.getSessionDir(), "unrestorable.jsonl"),
				`${[
					{ type: "session", version: 3, id: "unrestorable", timestamp, cwd },
					{
						type: "model_change",
						id: "model",
						parentId: null,
						timestamp,
						model: "missing-provider/missing-model",
						role: "default",
					},
					{
						type: "message",
						id: "user",
						parentId: "model",
						timestamp,
						message: { role: "user", content: "Hello", timestamp: Date.parse(timestamp) },
					},
				]
					.map(entry => JSON.stringify(entry))
					.join("\n")}\n`,
			);
			const showErrorSpy = vi.spyOn(mode, "showError");

			expect(await executeBuiltinSlashCommand("/resume unrestorable", { ctx: mode })).toBe(true);

			expect(showErrorSpy).toHaveBeenCalledWith(
				"Could not restore model missing-provider/missing-model. Use --model to choose a model, or add a retry.fallbackChains key that maps the old selector to the new one.",
			);
			expect(session.sessionFile).toBe(previousFile);
		} finally {
			await cleanup();
		}
	});

	// The switch commits, then a host callback it runs after the commit throws: the session is on the target, so the
	// user is shown the target's transcript and told both that the session changed and what failed.
	it("re-renders the target and names the move and the failure when a host callback throws after the switch committed", async () => {
		const { mode, session, cleanup } = await createMode({ modelFallback: true });
		try {
			const target = await writeTarget(session, "fallback-target", "anthropic/missing-model-for-resume");
			// A host that takes the fallback warning and then throws, as an SDK host's callback may.
			const switchSession = session.switchSession.bind(session);
			vi.spyOn(session, "switchSession").mockImplementation((sessionPath, options) =>
				switchSession(sessionPath, {
					...options,
					onModelFallback: warning => {
						options?.onModelFallback?.(warning);
						throw new Error("the host's fallback callback failed");
					},
				}),
			);
			const seen = surfaceOf(mode, session);

			expect(await executeBuiltinSlashCommand("/resume fallback-target", { ctx: mode })).toBe(true);

			expect({ sessionFile: session.sessionFile, seen }).toEqual({
				sessionFile: target,
				seen: [
					`render: ${target}`,
					"status: Resumed session",
					"warning: Could not restore model anthropic/missing-model-for-resume. Using anthropic/claude-sonnet-4-5",
					"error: Switched to session fallback-target, but finishing the switch failed: the host's fallback callback failed",
				],
			});
		} finally {
			await cleanup();
		}
	});
});
