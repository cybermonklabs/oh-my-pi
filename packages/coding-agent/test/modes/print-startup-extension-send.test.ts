import { afterEach, describe, expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("print mode extension startup sends", () => {
	test("awaits a send made during session_start before the first prompt", async () => {
		using dir = TempDir.createSync("omp-print-startup-send-");
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const events: string[] = [];
		const extensionSend = Promise.withResolvers<void>();
		let actions: ExtensionActions | undefined;
		const runner = {
			initialize: (initialActions: ExtensionActions) => {
				actions = initialActions;
			},
			onError: () => {},
			emit: async (event: { type: string }) => {
				// The handler does not await its send, as an extension that fires and forgets.
				if (event.type === "session_start") actions!.sendUserMessage("from session_start");
			},
		};
		const session = {
			subscribe: () => () => {},
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(dir.path()),
			extensionRunner: runner,
			disableStopTimeTodoReminders: () => {},
			waitForRunEnd: async () => {},
			prepareForHeadlessAdvisorDrain: () => {},
			waitForIdle: async () => {},
			setTextOutput: () => {},
			waitForAdvisorCatchup: async () => true,
			sendUserMessage: async (content: string) => {
				events.push(`send start: ${content}`);
				await extensionSend.promise;
				events.push(`send end: ${content}`);
			},
			prompt: async (text: string) => {
				events.push(`prompt: ${text}`);
			},
			getLastAssistantMessage: () => undefined,
			dispose: async () => {},
		} as unknown as AgentSession;
		const run = runPrintMode(session, { mode: "text", messages: ["first prompt"] });
		await Bun.sleep(20);
		extensionSend.resolve();
		expect(await run).toBe(0);
		expect(events).toEqual([
			"send start: from session_start",
			"send end: from session_start",
			"prompt: first prompt",
		]);
	});
});
