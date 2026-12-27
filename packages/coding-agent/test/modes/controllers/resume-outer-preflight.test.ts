import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import * as core from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createTools, type Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * `modelFallback`: a switch into a session whose saved model is missing keeps the current model and warns, as an
 * interactive session with `retry.modelFallback` does. `extensions`: the session has an extension runner, and its
 * journal is on disk, so an extension command can switch or reload it.
 */
async function createMode(opts: { flushFails?: boolean; modelFallback?: boolean; extensions?: boolean } = {}): Promise<{
	mode: InteractiveMode;
	session: AgentSession;
	extensionRunner?: ExtensionRunner;
	cleanup: () => Promise<void>;
}> {
	resetSettingsForTest();
	const tempDir = TempDir.createSync("@pi-resume-outer-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		...(opts.modelFallback ? { "retry.modelFallback": true } : {}),
	});

	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");

	const initialTools = await createTools(
		{ cwd: tempDir.path(), hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*", settings },
		["read"],
	);
	const toolRegistry = new Map<string, Tool>(initialTools.map(tool => [tool.name, tool] as const));
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
	if (opts.extensions) {
		sessionManager.appendMessage({ role: "user", content: "Current session", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
	}
	const extensionRunner = opts.extensions
		? new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry)
		: undefined;
	const session = new AgentSession({
		agent: new core.Agent({
			initialState: { model, systemPrompt: ["Test"], tools: initialTools, messages: [] },
		}),
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry,
		extensionRunner,
		allowSessionModelFallback: opts.modelFallback,
		rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
	});
	const mode = new InteractiveMode(session, "test");
	vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
	vi.spyOn(mode, "ensureLoadingAnimation").mockImplementation(() => {});
	mode.ui.requestRender = vi.fn();

	// Make settings.flush fail or succeed as configured.
	vi.spyOn(mode.settings, "flush").mockImplementation(async () => {
		if (opts.flushFails) throw new Error("disk full");
	});

	return {
		mode,
		session,
		extensionRunner,
		cleanup: async () => {
			resetSettingsForTest();
			authStorage.close();
			await tempDir.remove();
		},
	};
}

/** A journal `<id>.jsonl` beside the session's own, with one user turn, saved with `model` when given. */
async function writeTarget(session: AgentSession, id: string, model?: string): Promise<string> {
	const file = path.join(session.sessionManager.getSessionDir(), `${id}.jsonl`);
	const timestamp = "2026-06-01T00:00:00.000Z";
	const header = { type: "session", version: 3, id, timestamp, cwd: session.sessionManager.getCwd() };
	const modelChange = model
		? [{ type: "model_change", id: "model", parentId: null, timestamp, model, role: "default" }]
		: [];
	const turn = {
		type: "message",
		id: "user",
		parentId: model ? "model" : null,
		timestamp,
		message: { role: "user", content: "Target turn", timestamp: Date.parse(timestamp) },
	};
	await Bun.write(file, `${[header, ...modelChange, turn].map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

/**
 * What the user is shown from now on, in order: each transcript render (with the journal the session runs then), and
 * each status, warning and error line.
 */
function surfaceOf(mode: InteractiveMode, session: AgentSession): string[] {
	const seen: string[] = [];
	vi.spyOn(mode, "renderInitialMessages").mockImplementation(async () => {
		seen.push(`render: ${session.sessionFile}`);
	});
	vi.spyOn(mode, "reloadTodos").mockResolvedValue(undefined);
	vi.spyOn(mode, "showStatus").mockImplementation(message => {
		seen.push(`status: ${message}`);
	});
	vi.spyOn(mode, "showWarning").mockImplementation(message => {
		seen.push(`warning: ${message}`);
	});
	vi.spyOn(mode, "showError").mockImplementation(message => {
		seen.push(`error: ${message}`);
	});
	return seen;
}

/** Fail Bash's settle of the next transition that commits, the first step after a switch's commit. */
function failBashSettleAtCommit(): void {
	const finish = BashRunner.prototype.finishSessionTransition;
	spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
		this: BashRunner,
		...args: Parameters<BashRunner["finishSessionTransition"]>
	) {
		if (args[1]) throw new Error("injected failure after the commit");
		return finish.apply(this, args);
	});
}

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

describe("an extension command's switch or reload whose step after its commit fails", () => {
	it.each([
		["initial", "switchSession"],
		["initial", "reload"],
		["reinitialized", "switchSession"],
		["reinitialized", "reload"],
	] as const)("%s context: %s re-renders the session it runs and then shows the failure", async (binding, action) => {
		const { mode, session, extensionRunner, cleanup } = await createMode({ extensions: true });
		try {
			if (!extensionRunner) throw new Error("Expected an extension runner");
			mode.ui.requestComponentRender = vi.fn();
			const controller = new ExtensionUiController(mode);
			await controller.initHooksAndCustomTools();
			if (binding === "reinitialized") controller.initializeHookRunner(extensionRunner.getUIContext(), true);
			const context = extensionRunner.createCommandContext();
			// Its own id per row: a session of an earlier row, never disposed, still claims the id it switched to.
			const targetId = `${binding}-extension-target`;
			const target = action === "switchSession" ? await writeTarget(session, targetId) : session.sessionFile;
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			const result = action === "switchSession" ? await context.switchSession(target!) : await context.reload();

			expect({ result, sessionFile: session.sessionFile, seen }).toEqual(
				action === "switchSession"
					? {
							result: { cancelled: false },
							sessionFile: target,
							seen: [
								`render: ${target}`,
								`error: Switched to session ${targetId}, but finishing the switch failed: injected failure after the commit`,
							],
						}
					: {
							result: undefined,
							sessionFile: target,
							seen: [
								`render: ${target}`,
								"status: Reloaded session",
								"error: Reloaded the session, but finishing the reload failed: injected failure after the commit",
							],
						},
			);
		} finally {
			await cleanup();
		}
	});
});
