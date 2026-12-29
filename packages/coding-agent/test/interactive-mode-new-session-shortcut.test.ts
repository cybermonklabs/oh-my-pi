import { expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { InputController } from "../src/modes/controllers/input-controller";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { assistantMessage, messageTexts, userMessage } from "./helpers/agent-session-8";
import { fsError, installFullDisk, nextTurn } from "./helpers/refusing-session-stores";
import { rejectionMessage, trackUnhandled } from "./helpers/rejection";
import { createModeHarness } from "./helpers/tcodingagen19";

it("reports a refused new-session shortcut without an unhandled rejection or losing the conversation, then recovers", async () => {
	let file: string | undefined;
	const disk = installFullDisk(target => target === file, false);
	disk.dirs = false;
	disk.error = () => fsError("EACCES", "EACCES: permission denied, write");
	const model = createMockModel({ handler: () => ({ content: ["CONTINUED_ANSWER"] }) });
	const h = await createModeHarness({
		startTerminal: true,
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { streamFn: model.stream, getApiKey: () => "test-key" },
		sessionManager: dir => SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true }),
	});
	const tracker = trackUnhandled();
	try {
		const { mode, session, term } = h;
		const manager = session.sessionManager;
		file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persistent session file");
		mode.keybindings = KeybindingsManager.inMemory({ "app.session.new": "ctrl+n" });
		mode.shell.focus(mode.composer.field);
		new InputController(mode).setupKeyHandlers();
		for (const message of [userMessage("ORIGINAL_QUESTION"), assistantMessage("ORIGINAL_ANSWER")]) {
			manager.appendMessage(message);
			session.agent.appendMessage(message);
		}
		await manager.ensureOnDisk();
		await manager.flush();
		const id = manager.getSessionId();
		disk.full = true;
		const held = userMessage("HELD_REFUSED_ENTRY");
		manager.appendMessage(held);
		session.agent.appendMessage(held);
		expect(await rejectionMessage(manager.flush())).toContain("permission denied");
		const originalContext = JSON.stringify(session.agent.state.messages);
		mode.rebuildChatFromMessages();

		let completed = Promise.withResolvers<void>();
		const startNew = mode.handleNewCommand.bind(mode);
		vi.spyOn(mode, "handleNewCommand").mockImplementation(async () => {
			try {
				await startNew();
			} finally {
				completed.resolve();
			}
		});
		term.press("ctrl+n");
		await completed.promise;
		await nextTurn();
		await term.settle();

		expect(tracker.capture()).toEqual([]);
		expect(term.text()).toContain("permission denied");
		expect(session.isDisposed).toBe(false);
		expect(manager.getSessionId()).toBe(id);
		expect(JSON.stringify(session.agent.state.messages)).toBe(originalContext);
		expect(
			manager
				.getEntries()
				.filter(
					entry =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "HELD_REFUSED_ENTRY",
				),
		).toHaveLength(1);
		expect(await Bun.file(file).text()).not.toContain("HELD_REFUSED_ENTRY");

		disk.full = false;
		await manager.flush();
		expect((await Bun.file(file).text()).split("HELD_REFUSED_ENTRY")).toHaveLength(2);
		await session.prompt("CONTINUE_AFTER_REFUSAL");
		await session.waitForIdle();
		expect(messageTexts(model.calls.at(-1)!.context.messages)).toEqual(
			expect.arrayContaining([
				"ORIGINAL_QUESTION",
				"ORIGINAL_ANSWER",
				"HELD_REFUSED_ENTRY",
				"CONTINUE_AFTER_REFUSAL",
			]),
		);
		await manager.flush();
		completed = Promise.withResolvers<void>();
		term.press("ctrl+n");
		await completed.promise;
		await nextTurn();
		await term.settle();
		expect(tracker.capture()).toEqual([]);
		expect(manager.getSessionId()).not.toBe(id);
		expect(term.text()).toContain("New session started");
	} finally {
		tracker.release();
		disk.full = false;
		await h.dispose();
	}
});
