import { afterEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode with a turn started by a session_start handler", () => {
	let h: ModeHarness | undefined;
	let modelGate: PromiseWithResolvers<void> | undefined;

	afterEach(async () => {
		modelGate?.resolve();
		await h?.dispose();
		h = undefined;
	});

	it("finishes init, renders the streaming startup turn and accepts a steer during it", async () => {
		const modelCallStarted = Promise.withResolvers<void>();
		modelGate = Promise.withResolvers<void>();
		const gate = modelGate.promise;
		const mock = createMockModel({
			handler: async () => {
				modelCallStarted.resolve();
				await gate;
				return { content: ["STARTUP_REPLY"] };
			},
		});
		const runtime = new ExtensionRuntime();
		let extension: Extension | undefined;
		h = await createModeHarness({
			agent: { getApiKey: () => "test-key", streamFn: mock.stream },
			terminal: { columns: 120, rows: 32 },
			setup: async ({ dir, authStorage }) => {
				authStorage.keys.setRuntime("anthropic", "test-key");
				extension = await loadExtensionFromFactory(
					pi => {
						pi.on("session_start", () => {
							pi.sendUserMessage("STARTUP_ANNOUNCE");
						});
					},
					dir,
					new EventBus(),
					runtime,
					"startup-turn",
				);
			},
			session: ({ dir, sessionManager, modelRegistry }) => {
				if (!extension) throw new Error("Expected startup extension");
				return {
					settings: Settings.isolated({ "compaction.enabled": false }),
					extensionRunner: new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry),
				};
			},
		});
		const { mode, session, term } = h;
		const order: string[] = [];
		const { composer } = mode;
		const setDisableSubmit = composer.setDisableSubmit.bind(composer);
		vi.spyOn(composer, "setDisableSubmit").mockImplementation(disabled => {
			if (!disabled) order.push("takes input");
			setDisableSubmit(disabled);
		});
		const sendUserMessage = session.sendUserMessage.bind(session);
		vi.spyOn(session, "sendUserMessage").mockImplementation((content, options) => {
			order.push("sends");
			return sendUserMessage(content, options);
		});
		await withTimeout(mode.init({ suppressWelcomeIntro: true }), 10_000, "init waited for the startup turn");
		expect(order).toEqual(["takes input", "sends"]);
		await withTimeout(modelCallStarted.promise, 10_000, "startup turn did not start");
		expect(session.isStreaming).toBe(true);
		await term.waitFor(rows => rows.some(row => row.includes("STARTUP_ANNOUNCE")));
		expect(term.text()).toContain("STARTUP_ANNOUNCE");

		term.type("steer during the turn");
		term.press("enter");
		await term.waitFor(() => session.queuedMessageCount === 1);
		expect(session.queuedMessageCount).toBe(1);
		expect(mode.composer.text()).toBe("");
		expect(session.isStreaming).toBe(true);

		modelGate.resolve();
		await term.waitFor(rows => rows.some(row => row.includes("STARTUP_REPLY")));
		expect(term.text()).toContain("STARTUP_REPLY");
	}, 30_000);
});
