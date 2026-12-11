import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, SendUserInputResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { initTheme } from "../src/ui/theme/service";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { assertTagGone, persistedTranscript, TAG, type WithdrawQueued } from "./fixtures/queued-withdrawal";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { ONE_PIXEL_PNG } from "./helpers/skill-image-vision";
import { createModeTerminal } from "./helpers/mode-terminal";

describe("terminal draft restoration after prompt setup", () => {
	const queuedText = "withdraw this image prompt";
	const laterText = "unrelated request";
	const image: ImageContent = {
		type: "image",
		mimeType: "image/png",
		data: ONE_PIXEL_PNG,
	};
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;
	let mock: MockModel;
	let api: ExtensionAPI;
	let withdraw: WithdrawQueued;

	beforeAll(() => initTheme());

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-terminal-draft-");
		const cwd = tempDir.path();
		await Settings.init({ inMemory: true, cwd });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 test model");

		const manager = SessionManager.create(cwd, cwd);
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				api = pi;
				pi.on("input", event =>
					event.source === "extension" && event.text === queuedText ? { images: [image] } : undefined,
				);
			},
			cwd,
			new EventBus(),
			runtime,
			"draft-test",
		);
		const runner = new ExtensionRunner([extension], runtime, cwd, manager, modelRegistry);
		mock = createMockModel({ handler: { content: ["Done"] } });
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
			}),
			sessionManager: manager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"todo.enabled": false,
				"retry.modelFallback": false,
			}),
			modelRegistry,
			extensionRunner: runner,
		});
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		await mode.initHooksAndCustomTools();
		const withdrawQueued = runner.createCommandContext().withdrawQueued;
		if (!withdrawQueued) throw new Error("Expected the terminal to wire withdrawQueued");
		withdraw = withdrawQueued;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		HistoryStorage.close();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	function holdImageNormalization() {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (!images?.length) return images;
			entered.resolve();
			await release.promise;
			return images;
		});
		return { entered: entered.promise, release: release.resolve };
	}

	async function expectNoDraftOrDelivery(text: string, previousCalls: number) {
		expect(mode.composer.text()).toBe("");
		expect(mode.composer.pendingImages).toEqual([]);
		assertTagGone(session);
		expect(mock.calls).toHaveLength(previousCalls);

		await session.prompt(laterText);
		await session.waitForIdle();
		const transcript = persistedTranscript(session.sessionManager);
		expect(transcript.map(message => message.tag)).not.toContain(TAG);
		expect(transcript.map(message => message.text)).not.toContain(text);
		expect(transcript).toContainEqual({ text: laterText, tag: undefined });
		expect(mock.calls).toHaveLength(previousCalls + 1);
		const nextRequest = JSON.stringify(mock.calls.at(-1)?.context.messages);
		expect(nextRequest).toContain(laterText);
		expect(nextRequest).not.toContain(text);
	}

	it("does not restore tagged input withdrawn during queue image preparation", async () => {
		const normalization = holdImageNormalization();
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		mock.push(async () => {
			started.resolve();
			await finish.promise;
			return { content: ["Opening reply"] };
		});
		const running = session.prompt("open a turn");
		let pending: Promise<SendUserInputResult> | undefined;
		try {
			await withTimeout(
				Promise.race([
					started.promise,
					running.then(() => {
						throw new Error("The opening run ended before reaching the model");
					}),
				]),
				2_000,
				"The opening model call never started",
			);
			pending = api.sendUserInput(queuedText, { tag: TAG });
			await withTimeout(
				Promise.race([
					normalization.entered,
					pending.then(() => {
						throw new Error("The queued input returned before image normalization");
					}),
				]),
				2_000,
				"The queued input did not reach image normalization",
			);
			expect(withdraw([TAG])).toEqual({
				withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
				taken: [],
			});
			normalization.release();
			expect(await pending).toEqual({ handled: "withdrawn" });
		} finally {
			normalization.release();
			finish.resolve();
			await Promise.allSettled([pending, running]);
		}
		await running;
		await expectNoDraftOrDelivery(queuedText, 1);
	});

	it.each([undefined, TAG])(
		"restores an aborted terminal prompt with its image and unsent follow-up (tag: %s)",
		async tag => {
			const normalization = holdImageNormalization();
			const pending = session.prompt("retry this prompt", {
				tag,
				images: [image],
				followUps: ["keep my follow-up"],
			});
			try {
				await withTimeout(
					Promise.race([
						normalization.entered,
						pending.then(() => {
							throw new Error("The native prompt returned before image normalization");
						}),
					]),
					2_000,
					"The native input did not reach image normalization",
				);
				await session.abort({ reason: USER_INTERRUPT_LABEL });
			} finally {
				normalization.release();
				await pending.catch(() => {});
			}
			expect(await pending).toBe(true);
			expect(mode.composer.expandedText()).toBe("=>\n1. retry this prompt\n2. keep my follow-up");
			expect(mode.composer.pendingImages).toEqual([image]);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			expect(persistedTranscript(session.sessionManager)).toEqual([]);
			expect(mock.calls).toHaveLength(0);
		},
	);
});
