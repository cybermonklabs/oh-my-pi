import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { AccountPoolUnavailableError } from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI, SendUserInputResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { assertTagGone, persistedTranscript, TAG, type WithdrawQueued } from "./fixtures/queued-withdrawal";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/**
 * Regression for issue #2372 — pressing Ctrl+T (or any other rebuild path)
 * during the pre-streaming window after a user submission must not erase the
 * optimistically-rendered user message. `startPendingSubmission` paints the
 * user's message before `session.prompt(...)` has appended it to session
 * entries; a `rebuildChatFromMessages()` in that window used to wipe it
 * because `buildTranscriptSessionContext()` has no record of it yet.
 */
describe("issue #2372 pre-streaming chat rebuild preserves optimistic submission", () => {
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;

	beforeAll(async () => {
		initTheme();
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "pause").mockReturnValue(process.stdin);
		vi.spyOn(process.stdin, "setEncoding").mockReturnValue(process.stdin);
		if (typeof process.stdin.setRawMode === "function") {
			vi.spyOn(process.stdin, "setRawMode").mockReturnValue(process.stdin);
		}

		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-issue-2372-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 test model");

		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		mode = new InteractiveMode(session, "test");
		mode.ui.requestRender = vi.fn();
	});

	beforeEach(() => {
		mode.clearOptimisticUserMessage();
		mode.chatContainer.clear();
		mode.locallySubmittedUserSignatures.clear();
		mode.optimisticUserMessageSignature = undefined;
		mode.isInitialized = false;
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		mode.stop();
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it("keeps the optimistic user message in chat after rebuildChatFromMessages before streaming starts", () => {
		const addMessageSpy = vi.spyOn(mode, "addMessageToChat");

		mode.startPendingSubmission({ text: "hello world" });
		expect(mode.optimisticUserMessageSignature).toBe("hello world\u00000");
		expect(addMessageSpy).toHaveBeenCalledTimes(1);
		expect(mode.chatContainer.children.length).toBeGreaterThan(0);

		// Pre-streaming rebuild: no streamingComponent yet, message is NOT in
		// session entries yet, signature is still set.
		expect(mode.streamingComponent).toBeUndefined();
		mode.rebuildChatFromMessages();
		// Signature stays set until EventController processes user message_start.
		expect(mode.optimisticUserMessageSignature).toBe("hello world\u00000");
		// The replay must have re-rendered the user message: total addMessageToChat
		// calls == initial optimistic add + 1 replay during rebuild.
		expect(addMessageSpy).toHaveBeenCalledTimes(2);
		const replayCall = addMessageSpy.mock.calls[1]?.[0];
		expect(replayCall).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "hello world" }],
			attribution: "user",
		});
		// Chat container is non-empty (the optimistic user message is back).
		expect(mode.chatContainer.children.length).toBeGreaterThan(0);
	});

	it("does not duplicate the user message once message_start has cleared the optimistic signature", () => {
		const addMessageSpy = vi.spyOn(mode, "addMessageToChat");

		mode.startPendingSubmission({ text: "hello again" });
		expect(addMessageSpy).toHaveBeenCalledTimes(1);

		// Simulate EventController#handleMessageStart having confirmed the user
		// message: signature is cleared, real session entry exists in the
		// transcript path. `#pendingSubmittedInput` may still be alive (we are
		// streaming) but the replay must NOT trigger.
		mode.optimisticUserMessageSignature = undefined;

		mode.rebuildChatFromMessages();

		// Only the initial optimistic add — no replay duplication.
		expect(addMessageSpy).toHaveBeenCalledTimes(1);
	});

	it("replaces raw slash optimistic text when message_start carries expanded content", async () => {
		mode.isInitialized = true;
		const controller = new EventController(mode);
		const addMessageSpy = vi.spyOn(mode, "addMessageToChat");

		mode.startPendingSubmission({ text: "/jira-task" });
		mode.rebuildChatFromMessages();
		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "user",
				content: [{ type: "text", text: "Expanded Jira task prompt" }],
				attribution: "user",
				timestamp: Date.now(),
			},
		});

		const renderedTexts = addMessageSpy.mock.calls.map(([message]) => {
			if (message.role !== "user") throw new Error(`Expected user message, got ${message.role}`);
			return typeof message.content === "string"
				? message.content
				: message.content
						.filter(content => content.type === "text")
						.map(content => content.text)
						.join("\n");
		});
		expect(renderedTexts).toEqual(["/jira-task", "/jira-task", "Expanded Jira task prompt"]);
		expect(mode.chatContainer.children).toHaveLength(1);
		expect(mode.optimisticUserMessageSignature).toBeUndefined();
		expect(mode.locallySubmittedUserSignatures.has("/jira-task\u00000")).toBe(false);
	});

	it("does not replace a pending optimistic prompt with another local user event", async () => {
		mode.isInitialized = true;
		const controller = new EventController(mode);
		const addMessageSpy = vi.spyOn(mode, "addMessageToChat");

		mode.startPendingSubmission({ text: "/jira-task" });
		mode.locallySubmittedUserSignatures.add("queued before prompt\u00000");

		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "user",
				content: [{ type: "text", text: "queued before prompt" }],
				attribution: "user",
				timestamp: Date.now(),
			},
		});

		expect(mode.optimisticUserMessageSignature).toBe("/jira-task\u00000");
		expect(mode.chatContainer.children).toHaveLength(2);
		expect(mode.locallySubmittedUserSignatures.has("queued before prompt\u00000")).toBe(false);

		await controller.handleEvent({
			type: "message_start",
			message: {
				role: "user",
				content: [{ type: "text", text: "Expanded Jira task prompt" }],
				attribution: "user",
				timestamp: Date.now(),
			},
		});

		const renderedTexts = addMessageSpy.mock.calls.map(([message]) => {
			if (message.role !== "user") throw new Error(`Expected user message, got ${message.role}`);
			return typeof message.content === "string"
				? message.content
				: message.content
						.filter(content => content.type === "text")
						.map(content => content.text)
						.join("\n");
		});
		expect(renderedTexts).toEqual(["/jira-task", "queued before prompt", "Expanded Jira task prompt"]);
		expect(mode.chatContainer.children).toHaveLength(2);
		expect(mode.optimisticUserMessageSignature).toBeUndefined();
	});

	it("does not replay after the submission is cancelled", () => {
		const addMessageSpy = vi.spyOn(mode, "addMessageToChat");

		mode.startPendingSubmission({ text: "cancel me" });
		expect(mode.optimisticUserMessageSignature).toBe("cancel me\u00000");
		mode.cancelPendingSubmission();

		// `cancelPendingSubmission` already rebuilds; after that, an explicit
		// rebuild must not resurrect the cancelled message.
		const callsAfterCancel = addMessageSpy.mock.calls.length;
		mode.rebuildChatFromMessages();
		expect(addMessageSpy).toHaveBeenCalledTimes(callsAfterCancel);
		expect(mode.optimisticUserMessageSignature).toBeUndefined();
	});

	it("recovers a cancelled submission without losing text and images added after Enter", () => {
		const submittedImage = { type: "image" as const, data: "YQ==", mimeType: "image/png" };
		const laterImage = { type: "image" as const, data: "Yg==", mimeType: "image/png" };
		mode.editor.setText("");
		mode.startPendingSubmission(
			{ text: "first [Image #1]", images: [submittedImage], imageLinks: ["file:///first.png"] },
			{ clearEditor: false },
		);
		mode.editor.pendingImages = [laterImage];
		mode.editor.pendingImageLinks = ["file:///later.png"];
		mode.editor.setCollapsedText("later [Image #1]");

		expect(mode.cancelPendingSubmission()).toBe(true);
		expect(mode.editor.getExpandedText()).toBe("first [Image #1]\nlater [Image #2]");
		expect(mode.editor.pendingImages).toEqual([submittedImage, laterImage]);
		expect(mode.editor.pendingImageLinks).toEqual(["file:///first.png", "file:///later.png"]);
	});
});

describe("terminal draft restoration after prompt setup", () => {
	const queuedText = "withdraw this image prompt";
	const directText = "withdraw this direct prompt";
	const laterText = "unrelated request";
	const image: ImageContent = {
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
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
		mode = new InteractiveMode(session, "test");
		mode.ui.requestRender = vi.fn();
		await mode.initHooksAndCustomTools();
		const withdrawQueued = runner.createCommandContext().withdrawQueued;
		if (!withdrawQueued) throw new Error("Expected the terminal to wire withdrawQueued");
		withdraw = withdrawQueued;
	});

	afterEach(async () => {
		mode.stop();
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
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
		expect(mode.editor.getText()).toBe("");
		expect(mode.editor.pendingImages).toEqual([]);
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

	it.each(["returns", "throws"] as const)(
		"does not restore tagged input when direct preflight %s after withdrawal",
		async outcome => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(session.modelRegistry, "getApiKey").mockImplementationOnce(async () => {
				entered.resolve();
				await release.promise;
				if (outcome === "throws") throw new AccountPoolUnavailableError("anthropic", session.sessionId);
				return "test-key";
			});
			vi.spyOn(session.modelRegistry, "missingKeyMayRecover").mockResolvedValueOnce(false);
			const pending = api.sendUserInput(directText, { tag: TAG });
			try {
				await withTimeout(
					Promise.race([
						entered.promise,
						pending.then(() => {
							throw new Error("The direct input returned before credential preflight");
						}),
					]),
					2_000,
					"The direct input did not reach credential preflight",
				);
				expect(withdraw([TAG])).toEqual({
					withdrawn: [{ tag: TAG, queue: "steering", state: "admitting", companions: [] }],
					taken: [],
				});
				release.resolve();
				expect(await pending).toEqual({ handled: "withdrawn" });
			} finally {
				release.resolve();
				await pending.catch(() => {});
			}
			await expectNoDraftOrDelivery(directText, 0);
		},
	);

	it("restores an ordinary aborted terminal prompt with its image and unsent follow-up", async () => {
		const normalization = holdImageNormalization();
		const pending = session.prompt("retry this prompt", { images: [image], followUps: ["keep my follow-up"] });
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
		expect(mode.editor.getExpandedText()).toBe("=>\n1. retry this prompt\n2. keep my follow-up");
		expect(mode.editor.pendingImages).toEqual([image]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
		expect(persistedTranscript(session.sessionManager)).toEqual([]);
		expect(mock.calls).toHaveLength(0);
	});
});
