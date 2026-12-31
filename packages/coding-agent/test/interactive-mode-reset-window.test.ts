import { afterEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import * as bashExecutor from "../src/exec/bash-executor";
import * as pythonExecutor from "../src/eval/py/executor";
import { InputController } from "../src/modes/controllers/input-controller";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { SessionMemory } from "../src/session/session-memory";
import { SessionManager } from "../src/session/session-manager";
import { initTheme } from "../src/ui/theme/service";
import type { ExtensionAPI } from "../src/extensibility/extensions/types";
import { inlineExtensionRunner, useSessionHarness, userMessage } from "./helpers/agent-session-8";
import { createModeTerminal } from "./helpers/mode-terminal";

function hold() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		open: () => release.resolve(),
		pass: async () => {
			reached.resolve();
			await release.promise;
		},
	};
}

function result(output: string): bashExecutor.BashResult {
	return {
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: output.length,
		outputLines: 1,
		outputBytes: output.length,
	};
}

describe("a command typed while the conversation is replaced", () => {
	const harness = useSessionHarness();
	const modes: InteractiveMode[] = [];
	afterEach(() => {
		for (const mode of modes.splice(0)) mode.stop();
		resetSettingsForTest();
	});

	async function createMode(on: (pi: ExtensionAPI) => void) {
		initTheme();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: harness.cwd });
		const manager = SessionManager.create(harness.cwd, `${harness.cwd}/sessions`);
		const extensionRunner = await inlineExtensionRunner(harness, manager, on);
		const { session } = harness.create({ sessionManager: manager, config: { extensionRunner } });
		const mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		modes.push(mode);
		const message = userMessage("earlier task");
		manager.appendMessage(message);
		session.agent.appendMessage(message);
		mode.rebuildChatFromMessages();
		await mode.initHooksAndCustomTools();
		return { mode, session, manager };
	}

	for (const kind of ["bash", "python"] as const) {
		it(`refuses a second ${kind} submission and Esc cancels the waiting first command`, async () => {
			const hooks: string[] = [];
			const { mode, session, manager } = await createMode(pi => {
				pi.on("user_bash", () => {
					hooks.push("user_bash");
					return undefined;
				});
				pi.on("user_python", () => {
					hooks.push("user_python");
					return undefined;
				});
			});
			const input = new InputController(mode);
			input.setupEditorSubmitHandler();
			const reset = hold();
			vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(reset.pass);
			const executor =
				kind === "bash"
					? vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(result("UNEXPECTED_START"))
					: vi
							.spyOn(pythonExecutor, "executePython")
							.mockResolvedValue({ ...result("UNEXPECTED_START"), displayOutputs: [], stdinRequested: false });
			const resetting = mode.handleResetContextCommand();
			await reset.reached;
			const command =
				kind === "bash" ? mode.handleBashCommand("echo first") : mode.handlePythonCommand("print('first')");
			const firstRun = kind === "bash" ? mode.bashRun : mode.pythonRun;
			const warning = vi.spyOn(mode, "showWarning");
			const second = mode.composer.onSubmit!(kind === "bash" ? "!echo second" : "$ print('second')", []);
			// A second command that is not refused would wait with the first one.
			await Promise.race([second, Bun.sleep(200)]);
			input.handleInterrupt({ confirmed: true });
			const waitingAfterCancel = kind === "bash" ? session.isBashWaiting : session.isEvalWaiting;
			const cancelCheckpoint = Promise.withResolvers<void>();
			setImmediate(cancelCheckpoint.resolve);
			await cancelCheckpoint.promise;
			const settledWhileHeld = Bun.peek.status(command);
			const slotAfterCancel = kind === "bash" ? mode.bashRun : mode.pythonRun;
			reset.open();
			await command;
			await resetting;
			await second;
			await manager.flush();
			const refused = warning.mock.calls.length;
			expect(refused).toBe(1);
			expect(waitingAfterCancel).toBe(false);
			expect(slotAfterCancel).toBeUndefined();
			expect(settledWhileHeld).toBe("fulfilled");
			expect(firstRun?.status()).toBe("cancelled");
			expect(hooks).toEqual([]);
			expect(executor).not.toHaveBeenCalled();
			expect(
				session.agent.state.messages.filter(m => m.role === "bashExecution" || m.role === "pythonExecution"),
			).toEqual([]);
		});
	}
});
