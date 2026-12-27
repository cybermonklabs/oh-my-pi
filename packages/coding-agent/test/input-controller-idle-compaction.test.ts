/**
 * Contract: a submission ends the main session's running idle compaction pass when it is taken, before its input
 * hooks run (Enter clears the editor first, so idle maintenance can no longer see it as composing), and holds idle
 * maintenance off until its dispatch ends. Esc ends a running idle pass.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createInputContext, type Gate, gate } from "./helpers/tcodingagen16";
import { useModeHarness } from "./helpers/tcodingagen19";

async function createHarness(hold: Gate) {
	const sessionManager = SessionManager.inMemory(process.cwd());
	const extension = await loadExtensionFromFactory(
		pi =>
			pi.on("input", async () => {
				await hold.hold();
				return undefined;
			}),
		process.cwd(),
		new EventBus(),
		new ExtensionRuntime(),
		"idle-compaction-input-test",
	);
	const runner = new ExtensionRunner(
		[extension],
		new ExtensionRuntime(),
		process.cwd(),
		sessionManager,
		{} as ModelRegistry,
	);
	const t = createInputContext({
		ctx: { sessionManager, settings: Settings.isolated({}) },
		session: { extensionRunner: runner, isIdleCompacting: true },
	});
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	return { ...t, controller };
}

describe("idle compaction and interactive input", () => {
	it("Enter ends the idle pass before its input hooks run, and holds idle maintenance off until dispatched", async () => {
		const hold = gate();
		const { editor, session, fn, controller } = await createHarness(hold);
		editor.setText("Fix the parser.");
		const submitting = editor.onSubmit?.("Fix the parser.", ["Fix the parser."]);
		await hold.entered;

		expect(session.revokeIdleCompaction).toHaveBeenCalledTimes(1);
		expect(controller.hasSubmissionDispatch).toBe(true);
		const syncs = fn.syncIdleMaintenanceView.mock.calls.length;

		hold.release();
		await submitting;
		expect(controller.hasSubmissionDispatch).toBe(false);
		expect(fn.syncIdleMaintenanceView.mock.calls.length).toBeGreaterThan(syncs);
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(session.prompt.mock.calls[0]?.[0]).toBe("Fix the parser.");
	});

	it("the follow-up key ends the idle pass before its input hooks run", async () => {
		const hold = gate();
		const { editor, session, controller } = await createHarness(hold);
		editor.setText("Fix the parser.");
		const submitting = controller.handleFollowUp();
		await hold.entered;
		expect(session.revokeIdleCompaction).toHaveBeenCalledTimes(1);
		expect(controller.hasSubmissionDispatch).toBe(true);
		hold.release();
		await submitting;
		expect(controller.hasSubmissionDispatch).toBe(false);
	});

	it("Esc ends a running idle pass", async () => {
		const { session, controller } = await createHarness(gate());
		controller.handleInterrupt();
		expect(session.abortCompaction).toHaveBeenCalledTimes(1);
	});
});

describe("idle compaction while a submission is dispatched", () => {
	const IDLE_TIMEOUT_MS = 60_000;
	/** Let the idle stretch's off-stack settling check run and arm its timers. */
	const flushSettlingCheck = () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		return promise;
	};
	const h = useModeHarness({
		startTerminal: true,
		session: () => ({
			settings: Settings.isolated({
				"startup.quiet": true,
				"compaction.idleEnabled": true,
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			}),
		}),
	});
	afterEach(() => vi.useRealTimers());

	it("does not start an idle pass while a submission's input hooks run, and re-arms once it is dispatched", async () => {
		const { mode, session } = h;
		await mode.init({ suppressWelcomeIntro: true });
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 100_000, contextWindow: 200_000, percent: 50 });
		const compact = vi.spyOn(session, "runIdleCompaction").mockResolvedValue();
		// A submission is between Enter and the session, its input hooks still running.
		let dispatching = true;
		const original = Object.getOwnPropertyDescriptor(InputController.prototype, "hasSubmissionDispatch");
		Object.defineProperty(InputController.prototype, "hasSubmissionDispatch", {
			get: () => dispatching,
			configurable: true,
		});
		try {
			vi.useFakeTimers();
			session.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			await flushSettlingCheck();
			vi.advanceTimersByTime(IDLE_TIMEOUT_MS * 2);
			expect(compact).not.toHaveBeenCalled();

			// The dispatch ends; its `finally` re-syncs the view, and the stretch re-arms with a fresh idle delay.
			dispatching = false;
			mode.syncIdleMaintenanceView();
			await flushSettlingCheck();
			vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
			expect(compact).toHaveBeenCalledTimes(1);
		} finally {
			if (original) Object.defineProperty(InputController.prototype, "hasSubmissionDispatch", original);
			else Reflect.deleteProperty(InputController.prototype, "hasSubmissionDispatch");
		}
	});
});
