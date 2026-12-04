/**
 * Skill/custom queued-message display contracts.
 *
 * Custom queued chips now ride on the queued AgentMessage itself via
 * details.__queueChipText. The session derives pending display directly from
 * the agent-core queue; there is no separate display mirror to splice.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { Container } from "@oh-my-pi/pi-tui";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { imageAttachmentSource } from "@oh-my-pi/pi-tui/prompt/image-source";
import { formatQueueShorthand } from "@oh-my-pi/pi-tui/prompt/queue-input";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const DRAFT_TEXT = "A newer draft I want to keep";
const DRAFT_LINK = "file:///tmp/draft-image.png";

/** Waits for `pending` under a deadline, so a stuck path fails the row with what it waited for instead of hanging. */
const wait = <T>(pending: Promise<T>, what: string) =>
	withTimeout(pending, 10_000, new Error(`Timed out waiting for ${what}`));

/** Put `text` over `images` in the editor, with `links` for their chips, as a draft typed there. */
function setDraft(mode: InteractiveMode, text: string, images: ImageContent[], links: (string | undefined)[]) {
	const editor = mode.editor;
	editor.clearDraft();
	editor.pendingImages = [...images];
	editor.pendingImageLinks = [...links];
	editor.imageLinks = editor.pendingImageLinks;
	editor.setCollapsedText(text);
}

/** The text the editor shows for `draft` and its images, read through the editor itself, which it leaves empty. */
function shownText(mode: InteractiveMode, draft: string, images: ImageContent[]): string {
	setDraft(
		mode,
		draft,
		images,
		images.map(() => undefined),
	);
	const text = mode.editor.getExpandedText();
	mode.editor.clearDraft();
	return text;
}

/** Type a draft with `image`, whose chip opens {@link DRAFT_LINK}, as the user does while a prompt is in flight. */
function typeDraft(mode: InteractiveMode, image: ImageContent): void {
	setDraft(mode, `${DRAFT_TEXT} [Image #1]`, [image], [DRAFT_LINK]);
}

type StubEditor = {
	setText: (text: string) => void;
	setCollapsedText: (text: string) => void;
	getText: () => string;
	getExpandedText: () => string;
	clearDraft: (historyText?: string) => void;
	addToHistory: Mock<(...args: unknown[]) => unknown>;
	onSubmit?: (text: string) => Promise<void>;
	pendingImages: ImageContent[];
	pendingImageLinks: (string | undefined)[];
	imageLinks?: (string | undefined)[];
};

type PromptCustomMessage = Mock<
	(
		message: {
			customType?: string;
			content?: string | (TextContent | ImageContent)[];
			display?: boolean;
			attribution?: string;
			details: SkillPromptDetails;
		},
		options?: {
			streamingBehavior?: "steer" | "followUp";
			queueChipText?: string;
			queueOnly?: boolean;
			onPromptQueued?: (queued: readonly unknown[]) => void;
			onPromptAdmitted?: () => void;
			origin?: "outside" | "inside";
			onPromptDropped?: () => void;
		},
	) => Promise<void>
>;

async function writeSkillFile(dir: string, skillName: string, body: string): Promise<Skill> {
	const skillPath = path.join(dir, `${skillName}.md`);
	await Bun.write(skillPath, `---\nname: ${skillName}\n---\n${body}\n`);
	return { name: skillName, description: "", filePath: skillPath, baseDir: dir, source: "test" };
}

function createStubInputControllerContext(opts: {
	skillCommands: Map<string, Skill>;
	isStreaming: boolean;
	isCompacting?: boolean;
	loopModeEnabled?: boolean;
}) {
	let editorText = "";
	const editor: StubEditor = {
		setText(text) {
			editorText = text;
		},
		// The stub skips chip collapsing so assertions read the wire-format text.
		setCollapsedText(text) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		getExpandedText() {
			return editorText;
		},
		clearDraft(historyText?: string) {
			if (historyText !== undefined) this.addToHistory(historyText);
			this.setText("");
			this.imageLinks = undefined;
			this.pendingImages = [];
			this.pendingImageLinks = [];
		},
		addToHistory: vi.fn(),
		pendingImages: [] as ImageContent[],
		pendingImageLinks: [] as (string | undefined)[],
	};
	const promptCustomMessage: PromptCustomMessage = vi.fn(async () => {});
	const prompt = vi.fn(async (_text: string, _options?: unknown) => {});
	const handleGoalModeCommand = vi.fn(async (_rest?: string) => {});
	const updatePendingMessagesDisplay = vi.fn();
	const requestRender = vi.fn();
	const showError = vi.fn();
	const renderOptimisticSkillMessage = vi.fn();
	const reconcileOptimisticSkillMessage = vi.fn();
	const clearOptimisticSkillMessage = vi.fn();
	const queueCompactionMessage = vi.fn((_text: string, _mode: "steer" | "followUp", _images?: ImageContent[]) => {});
	const setLoopPrompt = vi.fn((_prompt: string) => {});
	const armLoopAutoSubmit = vi.fn();
	const ctx = {
		editor,
		ui: { requestRender },
		skillCommands: opts.skillCommands,
		fileSlashCommands: new Set<string>(),
		session: {
			isStreaming: opts.isStreaming,
			isCompacting: opts.isCompacting ?? false,
			isBashRunning: false,
			isEvalRunning: false,
			extensionRunner: undefined,
			prompt,
			buildUserSkillPrompt: buildSkillPromptMessage,
			promptCustomMessage,
		},
		get viewSession() {
			return (this as typeof ctx).session;
		},
		showError,
		handleGoalModeCommand,
		goalModeEnabled: false,
		updatePendingMessagesDisplay,
		isBashMode: false,
		isPythonMode: false,
		loopModeEnabled: opts.loopModeEnabled ?? false,
		setLoopPrompt,
		armLoopAutoSubmit,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		withLocalSubmission: async (_text: string, fn: () => unknown) => fn(),
		queueCompactionMessage,
		optimisticSkillMessagePending: false,
		renderOptimisticSkillMessage,
		reconcileOptimisticSkillMessage,
		clearOptimisticSkillMessage,
		sessionManager: { getSessionId: () => "session", getLeafId: () => null },
	} as unknown as InteractiveModeContext;

	return {
		ctx,
		editor,
		prompt,
		promptCustomMessage,
		handleGoalModeCommand,
		updatePendingMessagesDisplay,
		requestRender,
		queueCompactionMessage,
		showError,
		renderOptimisticSkillMessage,
		reconcileOptimisticSkillMessage,
		clearOptimisticSkillMessage,
		setLoopPrompt,
		armLoopAutoSubmit,
	};
}

describe("InputController skill queue chip metadata", () => {
	let tempDir: TempDir;
	let skillCommands: Map<string, Skill>;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-skill-queue-stub-");
		const skill = await writeSkillFile(tempDir.path(), "test-skill", "Do the thing.");
		skillCommands = new Map<string, Skill>([["skill:test-skill", skill]]);
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	it("passes slash-form queueChipText for streaming skill steers", async () => {
		const { ctx, editor, promptCustomMessage, updatePendingMessagesDisplay, requestRender } =
			createStubInputControllerContext({ skillCommands, isStreaming: true });
		const controller = new InputController(ctx);

		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill arg1 arg2");
		await editor.onSubmit?.("/skill:test-skill arg1 arg2");

		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(promptCustomMessage.mock.calls[0]?.[1]).toEqual({
			streamingBehavior: "steer",
			queueChipText: "/skill:test-skill arg1 arg2",
			origin: "outside",
			onPromptDropped: expect.any(Function),
		});
		expect(promptCustomMessage.mock.calls[0]?.[0].details.__queueChipText).toBeUndefined();
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		expect(requestRender).toHaveBeenCalledTimes(1);
	});

	it("queues known skill steers during compaction instead of dispatching immediately", async () => {
		const { ctx, editor, promptCustomMessage, queueCompactionMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
			isCompacting: true,
		});
		const controller = new InputController(ctx);

		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill arg1 arg2");
		await editor.onSubmit?.("/skill:test-skill arg1 arg2");

		expect(queueCompactionMessage).toHaveBeenCalledWith("/skill:test-skill arg1 arg2", "steer", undefined);
		expect(promptCustomMessage).not.toHaveBeenCalled();
	});

	it("captures the loop prompt for a /skill: submission (regression: /loop never resubmitted a skill prompt)", async () => {
		const { ctx, editor, promptCustomMessage, setLoopPrompt, armLoopAutoSubmit } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
			loopModeEnabled: true,
		});
		const controller = new InputController(ctx);

		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill arg1 arg2");
		await editor.onSubmit?.("/skill:test-skill arg1 arg2");

		expect(setLoopPrompt).toHaveBeenCalledWith("/skill:test-skill arg1 arg2");
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(armLoopAutoSubmit).toHaveBeenCalledTimes(1);
	});

	it("captures the loop prompt for a /skill: submission queued during compaction", async () => {
		const { ctx, editor, queueCompactionMessage, setLoopPrompt } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
			isCompacting: true,
			loopModeEnabled: true,
		});
		const controller = new InputController(ctx);

		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill arg1 arg2");
		await editor.onSubmit?.("/skill:test-skill arg1 arg2");

		expect(setLoopPrompt).toHaveBeenCalledWith("/skill:test-skill arg1 arg2");
		expect(queueCompactionMessage).toHaveBeenCalledWith("/skill:test-skill arg1 arg2", "steer", undefined);
	});

	it("passes slash-form queueChipText for streaming skill follow-ups", async () => {
		const { ctx, editor, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: true,
		});
		const controller = new InputController(ctx);

		editor.setText("/skill:test-skill arg1 arg2");
		await controller.handleFollowUp();

		expect(promptCustomMessage.mock.calls[0]?.[1]).toEqual({
			streamingBehavior: "followUp",
			queueChipText: "/skill:test-skill arg1 arg2",
			origin: "outside",
			onPromptDropped: expect.any(Function),
		});
	});

	it("keeps a draft typed while a Ctrl+Enter skill submission was failing", async () => {
		const { ctx, editor, promptCustomMessage, showError } = createStubInputControllerContext({
			skillCommands,
			isStreaming: true,
		});
		promptCustomMessage.mockImplementation(async () => {
			// The user keeps typing while dispatch is in flight.
			editor.setText("typed while dispatching");
			throw new Error("dispatch failed");
		});
		const controller = new InputController(ctx);

		editor.setText("/skill:test-skill go");
		await controller.handleFollowUp();

		expect(showError).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("/skill:test-skill go\n\ntyped while dispatching");
	});

	it("streaming follow-up applies builtin slash commands instead of queueing them", async () => {
		const { ctx, editor, prompt, handleGoalModeCommand } = createStubInputControllerContext({
			skillCommands,
			isStreaming: true,
		});
		const controller = new InputController(ctx);

		editor.setText("/goal set Ship the release");
		await controller.handleFollowUp();

		expect(handleGoalModeCommand.mock.calls[0]?.[0]).toBe("set Ship the release");
		expect(prompt).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("");
	});

	it("idle skill prompt still leaves queueChipText out of persisted details", async () => {
		const { ctx, editor, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
		});
		const controller = new InputController(ctx);

		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill arg1 arg2");
		await editor.onSubmit?.("/skill:test-skill arg1 arg2");

		expect(promptCustomMessage.mock.calls[0]?.[1]).toEqual({
			streamingBehavior: "steer",
			queueChipText: "/skill:test-skill arg1 arg2",
			origin: "outside",
			onPromptDropped: expect.any(Function),
		});
		expect(promptCustomMessage.mock.calls[0]?.[0].details.__queueChipText).toBeUndefined();
	});

	it("routes pending images through immediate skill submit and clears the draft", async () => {
		const image: ImageContent = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
		const { ctx, editor, promptCustomMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
		});
		const controller = new InputController(ctx);

		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill inspect this [Image #1]");
		editor.pendingImages = [image];
		editor.pendingImageLinks = ["file:///tmp/skill-image.png"];
		editor.imageLinks = editor.pendingImageLinks;
		await editor.onSubmit?.("/skill:test-skill inspect this [Image #1]");

		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		const message = promptCustomMessage.mock.calls[0]?.[0];
		if (!message || !Array.isArray(message.content)) {
			throw new Error("expected skill prompt to include image content blocks");
		}
		expect(message.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Do the thing.") });
		expect(message.content[1]).toEqual(image);
		expect(editor.getText()).toBe("");
		expect(editor.pendingImages).toEqual([]);
		expect(editor.pendingImageLinks).toEqual([]);
		expect(editor.imageLinks).toBeUndefined();
	});
});

describe("InputController optimistic skill row (#8895)", () => {
	let tempDir: TempDir;
	let skillCommands: Map<string, Skill>;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-skill-optimistic-stub-");
		const skill = await writeSkillFile(tempDir.path(), "test-skill", "Do the thing.");
		skillCommands = new Map<string, Skill>([["skill:test-skill", skill]]);
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	it("paints the optimistic row before dispatching the idle skill turn", async () => {
		const { ctx, editor, promptCustomMessage, renderOptimisticSkillMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: false,
		});
		// A slow preflight (memory recall, before_agent_start hooks, auto-thinking)
		// lives inside promptCustomMessage; the row must already be painted when the
		// dispatch begins, so it stays visible while that preflight runs.
		const order: string[] = [];
		renderOptimisticSkillMessage.mockImplementation(() => order.push("render"));
		promptCustomMessage.mockImplementation(async () => {
			order.push("dispatch");
		});

		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill go");
		await editor.onSubmit?.("/skill:test-skill go");

		expect(order).toEqual(["render", "dispatch"]);
		expect(renderOptimisticSkillMessage.mock.calls[0]?.[0]).toMatchObject({
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			attribution: "user",
			display: true,
			details: { name: "test-skill" },
		});
	});

	it("skips the optimistic row when the skill submission queues while streaming", async () => {
		const { ctx, editor, promptCustomMessage, renderOptimisticSkillMessage } = createStubInputControllerContext({
			skillCommands,
			isStreaming: true,
		});
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill go");
		await editor.onSubmit?.("/skill:test-skill go");

		expect(renderOptimisticSkillMessage).not.toHaveBeenCalled();
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
	});

	it("drops the optimistic row and restores the draft when dispatch throws", async () => {
		const { ctx, editor, promptCustomMessage, renderOptimisticSkillMessage, clearOptimisticSkillMessage, showError } =
			createStubInputControllerContext({ skillCommands, isStreaming: false });
		promptCustomMessage.mockImplementation(async () => {
			throw new Error("preflight failed");
		});

		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		editor.setText("/skill:test-skill go");
		await editor.onSubmit?.("/skill:test-skill go");

		expect(renderOptimisticSkillMessage).toHaveBeenCalledTimes(1);
		expect(clearOptimisticSkillMessage).toHaveBeenCalledTimes(1);
		expect(showError).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("/skill:test-skill go");
	});

	it.each([
		{ title: "returns a branch-dropped editor skill and its image", followUp: false },
		{ title: "returns a branch-dropped editor skill and its follow-up once in order", followUp: true },
	])(
		"$title",
		async ({ followUp }) => {
			const mock = createMockModel({ handler: { content: ["Done"] } });
			const fixture = await wait(
				createRealSession({
					agent: { convertToLlm, streamFn: mock.stream, getApiKey: () => "test-key" },
					persisted: true,
					settings: Settings.isolated({
						"compaction.enabled": false,
						"retry.enabled": false,
						"spelling.autocomplete": "off",
						"todo.enabled": false,
					}),
				}),
				"the real session to start",
			);
			const { session } = fixture;
			const draining = Promise.withResolvers<void>();
			const releaseDrain = Promise.withResolvers<void>();
			const setup = Promise.withResolvers<boolean>();
			const pending: Promise<unknown>[] = [];
			let mountedMode: InteractiveMode | undefined;
			try {
				const manager = session.sessionManager;
				manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
				const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
				session.agent.replaceMessages(manager.buildSessionContext().messages);
				await wait(manager.ensureOnDisk(), "the transcript to reach disk");
				resetSettingsForTest();
				await wait(Settings.init({ inMemory: true, cwd: fixture.tempDir.path() }), "the test settings to load");
				const theme = await wait(getThemeByName("dark"), "the terminal theme to load");
				if (!theme) throw new Error("Expected the dark terminal theme");
				setThemeInstance(theme);
				const composer = new Composer({ terminal: new VirtualTerminal(120, 32) });
				const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, composer);
				mountedMode = mode;
				vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => {});
				await wait(mode.init({ suppressWelcomeIntro: true }), "the TUI to wire up its editor");
				for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);
				session.setFollowUpMode("one-at-a-time", false);
				const oldId = manager.getSessionId();
				const drainRecorders = SessionAdvisors.prototype.drainAndDetachRecorders;
				vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(
					async function (this: SessionAdvisors) {
						draining.resolve();
						await wait(releaseDrain.promise, "the branch recorder drain to be released");
						await wait(drainRecorders.call(this), "the real recorder drain to finish");
					},
				);
				const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
				vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
					this: TurnRecovery,
					...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
				) {
					const result = claim.apply(this, args);
					if (args[0].some(m => m.role === "custom" && m.customType === SKILL_PROMPT_MESSAGE_TYPE)) {
						setup.resolve(session.agent.state.isStreaming);
					}
					return result;
				});
				const literalPrompt = vi.spyOn(session, "prompt");
				const painted = vi.spyOn(mode, "renderOptimisticSkillMessage");
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				const branched = session.branch(abandoned).catch((error: unknown) => error);
				pending.push(branched);
				await wait(draining.promise, "the branch to stop before replacing the transcript");

				const editor = mode.editor;
				const submitted = Promise.withResolvers<void>();
				const submit = editor.onSubmit;
				if (!submit) throw new Error("Expected the TUI to wire the editor submit handler");
				editor.onSubmit = text => {
					const result = Promise.resolve(submit(text));
					void result.then(submitted.resolve, submitted.reject);
					return result;
				};
				const followUpText = "Check the outcome next";
				const skillText = "/skill:test-skill arg1 arg2 [Image #1]";
				const draft = followUp ? formatQueueShorthand([skillText, followUpText]) : skillText;
				const input = followUp ? mode.getUserInput() : undefined;
				const dispatch = (async () => {
					await wait(submitted.promise, "the editor input to be handled");
					if (input) {
						const next = await wait(input, "the queued draft to reach the interactive input loop");
						expect(next.followUps).toEqual([followUpText]);
						await wait(submitInteractiveInput(mode, session, next), "the input loop to run the skill");
					}
				})().catch((error: unknown) => error);
				pending.push(dispatch);
				const image: ImageContent = { type: "image", data: PIXEL_PNG, mimeType: "image/png" };
				editor.setDraft(draft, [image]);
				editor.submit();

				expect(await wait(setup.promise, "the editor skill to reach the final claim")).toBe(false);
				expect(painted).toHaveBeenCalledTimes(1);
				expect(mock.calls).toEqual([]);
				expect(mode.optimisticSkillMessagePending).toBe(true);
				expect(mode.chatContainer.render(120).join("\n")).toContain("test-skill");
				expect(manager.getSessionId()).toBe(oldId);
				releaseDrain.resolve();
				expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
				expect(manager.getSessionId()).not.toBe(oldId);
				expect(await wait(dispatch, "the TUI to settle the skill submission")).toBeUndefined();
				await wait(session.waitForIdle(), "the branch and skill events to settle");
				expect(literalPrompt).not.toHaveBeenCalled();
				expect(mode.optimisticSkillMessagePending).toBe(false);

				expect(mock.calls).toEqual([]);
				expect(mode.chatContainer.render(120).join("\n")).not.toContain("test-skill");
				expect(editor.getExpandedText()).toBe(draft);
				expect(editor.pendingImages).toEqual([image]);
				expect(session.getQueuedMessages().followUp).toEqual([]);
				if (followUp) {
					expect(handback).toHaveBeenCalledTimes(1);
					expect(handback.mock.calls[0]?.[0].followUps).toEqual([followUpText]);
				}
			} finally {
				releaseDrain.resolve();
				try {
					await wait(Promise.allSettled(pending), "the editor submission and branch to settle");
				} finally {
					mountedMode?.stop();
					try {
						await wait(session.dispose(), "the real session to dispose");
					} finally {
						fixture.authStorage.close();
						fixture.tempDir.removeSync();
						resetSettingsForTest();
					}
				}
			}
		},
		30_000,
	);
});

describe("compaction skill re-invocation", () => {
	let tempDir: TempDir;
	let skillCommands: Map<string, Skill>;

	function firstPromptCustomCall(promptCustomMessage: PromptCustomMessage) {
		const call = promptCustomMessage.mock.calls[0];
		if (!call) {
			throw new Error("expected promptCustomMessage to be called");
		}
		return call;
	}

	function createCompactionDrainContext(queuedMessages: CompactionQueuedMessage[], loopModeEnabled = false) {
		const promptCustomMessageCalled = Promise.withResolvers<void>();
		const promptCustomMessage: PromptCustomMessage = vi.fn(async () => {
			promptCustomMessageCalled.resolve();
		});
		const prompt = vi.fn(async (_text: string, _options?: { streamingBehavior?: "steer" | "followUp" }) => {});
		const steer = vi.fn(async (_text: string, _images?: ImageContent[]) => {});
		const followUp = vi.fn(async (_text: string, _images?: ImageContent[]) => {});
		const armLoopAutoSubmit = vi.fn();
		const ctx = {
			skillCommands,
			compactionQueuedMessages: queuedMessages,
			loopModeEnabled,
			armLoopAutoSubmit,
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
			isKnownSlashCommand: vi.fn(() => false),
			recordLocalSubmission: vi.fn((_text: string, _imageCount: number) => vi.fn()),
			withLocalSubmission: vi.fn(async (_text: string, fn: () => unknown) => Promise.resolve(fn())),
			session: {
				buildUserSkillPrompt: buildSkillPromptMessage,
				promptCustomMessage,
				prompt,
				steer,
				followUp,
				dropQueuedMessages: vi.fn(),
			},
		} as unknown as InteractiveModeContext;
		return { ctx, promptCustomMessage, promptCustomMessageCalled, prompt, steer, followUp, armLoopAutoSubmit };
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-skill-compaction-stub-");
		const skill = await writeSkillFile(tempDir.path(), "test-skill", "Do the thing.");
		skillCommands = new Map<string, Skill>([["skill:test-skill", skill]]);
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	it("arms the loop after re-invoking a queued skill (regression: /loop never resubmitted after compaction)", async () => {
		const { ctx, promptCustomMessageCalled, armLoopAutoSubmit } = createCompactionDrainContext(
			[{ text: "/skill:test-skill arg1 arg2", mode: "steer" }],
			true,
		);
		const uiHelpers = new UiHelpers(ctx);

		await uiHelpers.flushCompactionQueue({ willRetry: false });
		await promptCustomMessageCalled;

		expect(armLoopAutoSubmit).toHaveBeenCalledTimes(1);
	});

	it("re-invokes a queued skill as a user-attributed skill prompt", async () => {
		const image: ImageContent = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
		const { ctx, promptCustomMessage, promptCustomMessageCalled, prompt, steer, followUp } =
			createCompactionDrainContext([{ text: "/skill:test-skill arg1 arg2", mode: "followUp", images: [image] }]);
		const uiHelpers = new UiHelpers(ctx);

		await uiHelpers.flushCompactionQueue({ willRetry: false });
		await promptCustomMessageCalled;

		const [message, options] = firstPromptCustomCall(promptCustomMessage);
		expect(message.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
		expect(message.attribution).toBe("user");
		if (!Array.isArray(message.content)) {
			throw new Error("expected queued skill prompt to preserve image content blocks");
		}
		const renderedText = message.content[0];
		if (renderedText?.type !== "text") {
			throw new Error("expected first content block to be rendered skill text");
		}
		// Bug fix contract: a re-invoked user skill identifies itself and exposes its
		// skill directory so relative skill paths resolve after compaction.
		expect(renderedText.text).toContain("Do the thing.");
		expect(renderedText.text).toContain(`[Skill directory: ${tempDir.path()}]`);
		expect(renderedText.text).toContain("arg1 arg2");
		expect(message.content[1]).toEqual(image);
		expect(message.details).toMatchObject({ name: "test-skill", args: "arg1 arg2", lineCount: 1 });
		// The flush also passes its own admission and drop callbacks; the skill prompt is sent, not queue-only, and as
		// a person typed it, from outside the session.
		expect(options).toEqual({
			streamingBehavior: "followUp",
			queueChipText: "/skill:test-skill arg1 arg2",
			onPromptQueued: expect.any(Function),
			onPromptAdmitted: expect.any(Function),
			onPromptDropped: expect.any(Function),
			origin: "outside",
		});
		expect(prompt).not.toHaveBeenCalled();
		expect(steer).not.toHaveBeenCalled();
		expect(followUp).not.toHaveBeenCalled();
	});

	it("queues retry-drained skills without appending them to session history", async () => {
		const fixture = await createRealSession();
		try {
			const image: ImageContent = { type: "image", data: "cmV0cnk=", mimeType: "image/png" };
			const { ctx } = createCompactionDrainContext([
				{ text: "/skill:test-skill retry args", mode: "followUp", images: [image] },
			]);
			ctx.session = fixture.session;
			const uiHelpers = new UiHelpers(ctx);

			await uiHelpers.flushCompactionQueue({ willRetry: true });

			expect(fixture.session.getQueuedMessages().followUp).toEqual(["/skill:test-skill retry args"]);
			const queued = fixture.session.agent.peekFollowUpQueue()[0];
			if (queued?.role !== "custom" || !Array.isArray(queued.content)) {
				throw new Error("expected retry-drained skill to be queued as image-bearing custom content");
			}
			expect(queued.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
			expect(queued.content[1]).toEqual(image);
			expect(fixture.session.messages).toEqual([]);
		} finally {
			await fixture.session.dispose();
			fixture.authStorage.close();
			fixture.tempDir.removeSync();
		}
	});

	it("keeps a compaction-queued skill and its image when a branch drops its enqueue", async () => {
		const fixture = await wait(createRealSession(), "the real session to start");
		const normalizing = Promise.withResolvers<void>();
		const releaseImage = Promise.withResolvers<void>();
		const pending: Promise<unknown>[] = [];
		try {
			const { session } = fixture;
			const manager = session.sessionManager;
			manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
			const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			const oldId = manager.getSessionId();
			const normalizeImages = imageLoading.normalizeModelContextImages;
			const normalization = vi
				.spyOn(imageLoading, "normalizeModelContextImages")
				.mockImplementationOnce(async (...args) => {
					normalizing.resolve();
					await wait(releaseImage.promise, "the skill image to be released for normalization");
					return await wait(normalizeImages(...args), "the real image normalization to finish");
				});
			const text = "/skill:test-skill inspect this";
			const image: ImageContent = {
				type: "image",
				data: PIXEL_PNG,
				mimeType: "image/png",
			};
			const { ctx } = createCompactionDrainContext([{ text, mode: "followUp", images: [image] }]);
			const { editor } = createStubInputControllerContext({ skillCommands, isStreaming: false });
			ctx.session = session;
			ctx.restoreDroppedPrompt = ({ text, images }) => {
				editor.setText(text);
				editor.pendingImages = images ?? [];
				return true;
			};
			const prompt = vi.spyOn(session, "prompt");
			const steer = vi.spyOn(session, "steer");
			const followUp = vi.spyOn(session, "followUp");
			const flushed = new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });
			pending.push(flushed);
			await wait(normalizing.promise, "the queue-only skill to prepare its image before enqueue");
			expect(manager.getSessionId()).toBe(oldId);
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(editor.getExpandedText()).toBe("");
			const branched = session.branch(abandoned).catch((error: unknown) => error);
			pending.push(branched);
			expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
			expect(manager.getSessionId()).not.toBe(oldId);
			releaseImage.resolve();
			await wait(flushed, "the TUI compaction queue to finish its skill handoff");

			for (const literalDispatch of [prompt, steer, followUp]) expect(literalDispatch).not.toHaveBeenCalled();
			expect(normalization.mock.calls[0]?.[0]).toEqual([image]);
			expect(ctx.compactionQueuedMessages).toEqual([]);
			// The fence dropped the stale enqueue: nothing is queued for the new transcript, and the editor holds the
			// skill with its original attachment.
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			expect(editor.getExpandedText()).toBe(text);
			expect(editor.pendingImages).toEqual([image]);
		} finally {
			releaseImage.resolve();
			try {
				await wait(Promise.allSettled(pending), "the branch and compaction flush to settle");
			} finally {
				try {
					await wait(fixture.session.dispose(), "the real session to dispose");
				} finally {
					fixture.authStorage.close();
					fixture.tempDir.removeSync();
				}
			}
		}
	}, 30_000);

	it("does not roll back a compaction-queued skill already returned to the editor", async () => {
		const mock = createMockModel({ handler: { content: ["Done"] } });
		const fixture = await wait(
			createRealSession({
				agent: { convertToLlm, streamFn: mock.stream, getApiKey: () => "test-key" },
				persisted: true,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"spelling.autocomplete": "off",
					"todo.enabled": false,
				}),
			}),
			"the real session to start",
		);
		const { session } = fixture;
		const normalizing = Promise.withResolvers<void>();
		const releaseImage = Promise.withResolvers<void>();
		const queuedAtFailure = Promise.withResolvers<readonly string[]>();
		const pending: Promise<unknown>[] = [];
		let mountedMode: InteractiveMode | undefined;
		try {
			const manager = session.sessionManager;
			manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
			const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			await wait(manager.ensureOnDisk(), "the transcript to reach disk");
			resetSettingsForTest();
			await wait(Settings.init({ inMemory: true, cwd: fixture.tempDir.path() }), "the test settings to load");
			const theme = await wait(getThemeByName("dark"), "the terminal theme to load");
			if (!theme) throw new Error("Expected the dark terminal theme");
			setThemeInstance(theme);
			const composer = new Composer({ terminal: new VirtualTerminal(120, 32) });
			const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, composer);
			mountedMode = mode;
			vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => {});
			await wait(mode.init({ suppressWelcomeIntro: true }), "the TUI to initialize");
			for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);

			const failedName = "queued-failure-skill";
			const failed = await wait(
				writeSkillFile(tempDir.path(), failedName, "Do not run."),
				"the later skill to reach disk",
			);
			mode.skillCommands.set(`skill:${failedName}`, failed);
			const buildSkill = session.buildUserSkillPrompt.bind(session);
			vi.spyOn(session, "buildUserSkillPrompt").mockImplementation((skill, input) => {
				if (skill.name === failedName) queuedAtFailure.resolve([...session.getQueuedMessages().followUp]);
				return wait(buildSkill(skill, input), `the ${skill.name} skill to build`);
			});
			const normalize = imageLoading.normalizeModelContextImages;
			vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (...args) => {
				normalizing.resolve();
				await wait(releaseImage.promise, "the first skill's image normalization to resume");
				return wait(normalize(...args), "the real image normalization to finish");
			});
			const text = "/skill:test-skill arg1 arg2";
			const image: ImageContent = { type: "image", data: PIXEL_PNG, mimeType: "image/png" };
			const first = { text, mode: "followUp", images: [image] } satisfies CompactionQueuedMessage;
			const later = { text: `/skill:${failedName}`, mode: "followUp" } satisfies CompactionQueuedMessage;
			mode.compactionQueuedMessages = [first, later];
			const restore = vi.spyOn(mode, "restoreDroppedPrompt");
			const showError = vi.spyOn(mode, "showError");
			const oldId = manager.getSessionId();
			// Keep the first entry from starting an idle turn before the flush can roll it back.
			const flushed = session.runModeExitTeardown(() =>
				new UiHelpers(mode).flushCompactionQueue({ willRetry: true }),
			);
			pending.push(flushed);
			await wait(normalizing.promise, "the first skill to prepare its image before enqueue");
			expect(mode.editor.getExpandedText()).toBe("");
			expect(session.getQueuedMessages().followUp).toEqual([]);
			const branched = session.branch(abandoned).catch((error: unknown) => error);
			pending.push(branched);
			expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
			expect(manager.getSessionId()).not.toBe(oldId);
			await wait(Bun.file(failed.filePath).delete(), "the later skill file to be removed before it is loaded");
			releaseImage.resolve();
			await wait(flushed, "the compaction flush to roll back");

			// The branch dropped the first skill, so nothing was queued when the later skill failed to load.
			expect(await wait(queuedAtFailure.promise, "the later skill's load attempt")).toEqual([]);
			expect(showError).toHaveBeenCalledTimes(1);
			expect(showError).toHaveBeenCalledWith(expect.stringContaining(`${failedName}.md`));
			expect(mock.calls).toEqual([]);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			expect(restore).toHaveBeenCalledTimes(1);
			expect(mode.editor.getExpandedText()).toBe(text);
			expect(mode.editor.pendingImages).toEqual([image]);
			expect(mode.compactionQueuedMessages).toEqual([later]);
		} finally {
			releaseImage.resolve();
			try {
				await wait(Promise.allSettled(pending), "the branch and compaction flush to settle");
			} finally {
				mountedMode?.stop();
				try {
					await wait(session.dispose(), "the real session to dispose");
				} finally {
					fixture.authStorage.close();
					fixture.tempDir.removeSync();
					resetSettingsForTest();
				}
			}
		}
	}, 30_000);

	it.each([
		{
			title: "removes a skill returned to the editor after the compaction batch rolled back",
			afterRollback: "empty",
		},
		{
			title: "returns a skill still in the restored queue ahead of the draft when a branch drops it",
			afterRollback: "draft",
		},
		{ title: "does not return a rolled-back skill again after Alt+Up and Ctrl+Enter", afterRollback: "resend" },
	])(
		"$title",
		async ({ afterRollback }) => {
			const resendReachedModel = Promise.withResolvers<void>();
			const finishResend = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: async () => {
					if (afterRollback === "resend") {
						resendReachedModel.resolve();
						await wait(finishResend.promise, "the user's resend to finish");
					}
					return { content: ["Done"] };
				},
			});
			const fixture = await wait(
				createRealSession({
					agent: { convertToLlm, streamFn: mock.stream, getApiKey: () => "test-key" },
					persisted: true,
					settings: Settings.isolated({
						"compaction.enabled": false,
						"retry.enabled": false,
						"retry.modelFallback": false,
						"spelling.autocomplete": "off",
						"todo.enabled": false,
					}),
				}),
				"the real session to start",
			);
			const { session } = fixture;
			const checkingKey = Promise.withResolvers<void>();
			const failKey = Promise.withResolvers<void>();
			const normalizing = Promise.withResolvers<void>();
			const releaseImage = Promise.withResolvers<void>();
			const rolledBack = Promise.withResolvers<string>();
			const pending: Promise<unknown>[] = [];
			let mountedMode: InteractiveMode | undefined;
			try {
				const manager = session.sessionManager;
				manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
				const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
				session.agent.replaceMessages(manager.buildSessionContext().messages);
				await wait(manager.ensureOnDisk(), "the transcript to reach disk");
				resetSettingsForTest();
				await wait(Settings.init({ inMemory: true, cwd: fixture.tempDir.path() }), "the test settings to load");
				const theme = await wait(getThemeByName("dark"), "the terminal theme to load");
				if (!theme) throw new Error("Expected the dark terminal theme");
				setThemeInstance(theme);
				const terminal = new VirtualTerminal(120, 32);
				const composer = new Composer({ terminal });
				const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, composer);
				mountedMode = mode;
				vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => {});
				await wait(mode.init({ suppressWelcomeIntro: true }), "the TUI to initialize");
				for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);

				// The first skill starts directly. A missing key rejects it, with no follow-ups to hand back.
				vi.spyOn(session.modelRegistry, "getApiKey").mockImplementationOnce(async () => {
					checkingKey.resolve();
					await wait(failKey.promise, "the first skill's key lookup to fail");
					return undefined;
				});
				const normalize = imageLoading.normalizeModelContextImages;
				vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (...args) => {
					normalizing.resolve();
					await wait(releaseImage.promise, "the second skill's image normalization to resume");
					return wait(normalize(...args), "the real image normalization to finish");
				});
				const showError = mode.showError.bind(mode);
				vi.spyOn(mode, "showError").mockImplementationOnce(message => {
					showError(message);
					rolledBack.resolve(message);
				});
				const restore = vi.spyOn(mode, "restoreDroppedPrompt");
				const enqueue = vi.spyOn(session.agent, "followUp");
				const text = "/skill:test-skill arg1 arg2";
				const image: ImageContent = { type: "image", data: PIXEL_PNG, mimeType: "image/png" };
				const first = { text: "/skill:test-skill first", mode: "followUp" } satisfies CompactionQueuedMessage;
				const skillText = afterRollback === "empty" ? text : `${text} [Image #1]`;
				const second = { text: skillText, mode: "followUp", images: [image] } satisfies CompactionQueuedMessage;
				mode.compactionQueuedMessages = [first, second];
				const oldId = manager.getSessionId();
				const flushed = session.runModeExitTeardown(() =>
					new UiHelpers(mode).flushCompactionQueue({ willRetry: false }),
				);
				pending.push(flushed);
				await wait(Promise.all([checkingKey.promise, normalizing.promise]), "both skill deliveries to pause");
				expect(mode.compactionQueuedMessages).toEqual([]);
				failKey.resolve();
				expect(await wait(rolledBack.promise, "the first skill's rejection to roll back the batch")).toContain(
					"No API key found",
				);
				expect(mode.compactionQueuedMessages).toEqual([first, second]);
				expect(mode.editor.getExpandedText()).toBe("");
				expect(restore).not.toHaveBeenCalled();

				const branched = session.branch(abandoned).catch((error: unknown) => error);
				pending.push(branched);
				expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
				expect(manager.getSessionId()).not.toBe(oldId);
				const draftImage: ImageContent = { type: "image", data: PIXEL_PNG, mimeType: "image/png" };
				let expectedDraft = "";
				let resend: Promise<void> | undefined;
				if (afterRollback === "draft") {
					expectedDraft = shownText(mode, `${text} [Image #2]\n\n${DRAFT_TEXT} [Image #1]`, [draftImage, image]);
					typeDraft(mode, draftImage);
				} else if (afterRollback === "resend") {
					expect(mock.calls).toEqual([]);
					terminal.sendInput("\x1b[1;3A"); // Alt+Up
					expect(mode.editor.getExpandedText()).toBe(skillText);
					expect(mode.editor.pendingImages).toEqual([image]);
					expect(mode.compactionQueuedMessages).toEqual([first]);
					terminal.sendInput("\x1b[13;5u"); // kitty CSI-u Ctrl+Enter
					resend = mode.waitForSubmissionDispatches();
					pending.push(resend);
					await wait(resendReachedModel.promise, "the user's resent skill to reach the model");
					expect(mode.editor.getExpandedText()).toBe("");
					expect(mode.editor.pendingImages).toEqual([]);
				}
				releaseImage.resolve();
				await wait(flushed, "the late skill delivery to settle after rollback");

				expect(session.getQueuedMessages().followUp).toEqual([]);
				if (resend) {
					// Check while the resend is live, before the model can take any late duplicate.
					const textAfterFlush = mode.editor.getExpandedText();
					const imagesAfterFlush = [...mode.editor.pendingImages];
					finishResend.resolve();
					await wait(resend, "Ctrl+Enter to settle");
					await wait(session.waitForIdle(), "the resent skill to finish its model turn");
					expect(mock.calls).toHaveLength(1);
					const input = mock.calls[0]?.context.messages.findLast(message => message.role === "user");
					expect(input?.content).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ type: "text", text: expect.stringContaining("arg1 arg2") }),
							expect.objectContaining({ type: "image", data: expect.any(String) }),
						]),
					);
					expect(mode.compactionQueuedMessages).toEqual([first]);
					expect(textAfterFlush).toBe("");
					expect(imagesAfterFlush).toEqual([]);
					expect(restore).not.toHaveBeenCalled();
				} else {
					expect(mock.calls).toEqual([]);
					// The branch drops the late skill before it reaches the follow-up queue.
					expect(enqueue.mock.calls.some(([message]) => message.role === "custom")).toBe(false);
					if (afterRollback === "draft") {
						expect(mode.compactionQueuedMessages).toEqual([first]);
						expect(mode.editor.getExpandedText()).toBe(expectedDraft);
						expect(mode.editor.pendingImages).toHaveLength(2);
						expect(mode.editor.pendingImages[0]).toBe(draftImage);
						expect(mode.editor.pendingImages[1]).toBe(image);
						expect(mode.editor.pendingImageLinks[0]).toBe(DRAFT_LINK);
					} else {
						expect(restore).toHaveBeenCalledTimes(1);
						expect(mode.editor.getExpandedText()).toBe(skillText);
						expect(mode.editor.pendingImages).toEqual([image]);
						expect(mode.compactionQueuedMessages).toEqual([first]);
					}
				}
			} finally {
				failKey.resolve();
				releaseImage.resolve();
				finishResend.resolve();
				try {
					await wait(Promise.allSettled(pending), "the branch and compaction flush to settle");
				} finally {
					mountedMode?.stop();
					try {
						await wait(session.dispose(), "the real session to dispose");
					} finally {
						fixture.authStorage.close();
						fixture.tempDir.removeSync();
						resetSettingsForTest();
					}
				}
			}
		},
		30_000,
	);
});

describe("compaction-queued input a branch drops", () => {
	const skillInput = "/skill:test-skill arg1 arg2";
	const failedName = "queued-failure-skill";
	const pngImage = (): ImageContent => ({ type: "image", data: PIXEL_PNG, mimeType: "image/png" });
	let tempDir: TempDir;
	let skillCommands: Map<string, Skill>;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-skill-branch-drop-");
		const skill = await writeSkillFile(tempDir.path(), "test-skill", "Do the thing.");
		skillCommands = new Map<string, Skill>([["skill:test-skill", skill]]);
	});

	afterEach(() => {
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	interface BranchRow {
		mode: InteractiveMode;
		session: AgentSession;
		terminal: VirtualTerminal;
		mock: MockModel;
		firstEntryId: string;
		/** Start the branch and wait until it stops before it replaces the transcript (its recorder drain). */
		hold(): Promise<void>;
		/** Let the held branch install its new transcript, and wait for it. */
		install(): Promise<void>;
		/** Work the row starts; it settles before the session is disposed. */
		pending: Promise<unknown>[];
		/** Holds the row takes; each is let go when the row ends, whatever its outcome. */
		releases: (() => void)[];
	}

	/** Run `row` on a real TUI and session whose transcript a branch replaces, set up as the editor rows above. */
	async function withBranch(row: (t: BranchRow) => Promise<void>, extensionFactory?: ExtensionFactory): Promise<void> {
		const mock = createMockModel({ handler: { content: ["Done"] } });
		const fixture = await wait(
			createRealSession({
				agent: { convertToLlm, streamFn: mock.stream, getApiKey: () => "test-key" },
				extensionFactory,
				persisted: true,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"spelling.autocomplete": "off",
					"todo.enabled": false,
				}),
			}),
			"the real session to start",
		);
		const { session } = fixture;
		const releaseDrain = Promise.withResolvers<void>();
		const pending: Promise<unknown>[] = [];
		const releases: (() => void)[] = [() => releaseDrain.resolve()];
		let mountedMode: InteractiveMode | undefined;
		try {
			const manager = session.sessionManager;
			const firstEntryId = manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
			const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			await wait(manager.ensureOnDisk(), "the transcript to reach disk");
			resetSettingsForTest();
			await wait(Settings.init({ inMemory: true, cwd: fixture.tempDir.path() }), "the test settings to load");
			const theme = await wait(getThemeByName("dark"), "the terminal theme to load");
			if (!theme) throw new Error("Expected the dark terminal theme");
			setThemeInstance(theme);
			const terminal = new VirtualTerminal(120, 32);
			const composer = new Composer({ terminal });
			const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, composer);
			mountedMode = mode;
			vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => {});
			await wait(mode.init({ suppressWelcomeIntro: true }), "the TUI to wire up its editor");
			for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);
			const oldId = manager.getSessionId();
			let branched: Promise<unknown> | undefined;
			const hold = async () => {
				const draining = Promise.withResolvers<void>();
				const drainRecorders = SessionAdvisors.prototype.drainAndDetachRecorders;
				vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(
					async function (this: SessionAdvisors) {
						draining.resolve();
						await wait(releaseDrain.promise, "the branch recorder drain to be released");
						await wait(drainRecorders.call(this), "the real recorder drain to finish");
					},
				);
				branched = session.branch(abandoned).catch((error: unknown) => error);
				pending.push(branched);
				await wait(draining.promise, "the branch to stop before replacing the transcript");
				expect(manager.getSessionId()).toBe(oldId);
			};
			const install = async () => {
				if (!branched) throw new Error("Expected the row to hold a branch first");
				releaseDrain.resolve();
				expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
				expect(manager.getSessionId()).not.toBe(oldId);
			};
			await row({ mode, session, terminal, mock, firstEntryId, hold, install, pending, releases });
		} finally {
			for (const release of releases) release();
			try {
				await wait(Promise.allSettled(pending), "the branch and compaction flush to settle");
			} finally {
				mountedMode?.stop();
				try {
					await wait(session.dispose(), "the real session to dispose");
				} finally {
					fixture.authStorage.close();
					fixture.tempDir.removeSync();
					resetSettingsForTest();
				}
			}
		}
	}

	/** Queue a `/skill:` and its image as the editor does when they are submitted during a compaction. */
	function queueSkill(mode: InteractiveMode, image: ImageContent): CompactionQueuedMessage {
		mode.queueCompactionMessage(`${skillInput} [Image #1]`, "steer", [image]);
		const queued = mode.compactionQueuedMessages.at(-1);
		if (!queued) throw new Error("Expected the skill in the compaction queue");
		return queued;
	}

	/** The next custom prompt the session takes, once it took it (and its branch stamp), and what it answers. */
	function nextCustomPrompt(session: AgentSession, reportDropTwice = false): Promise<{ sent: Promise<boolean> }> {
		const taken = Promise.withResolvers<{ sent: Promise<boolean> }>();
		const promptCustomMessage = session.promptCustomMessage.bind(session);
		vi.spyOn(session, "promptCustomMessage").mockImplementationOnce((...args) => {
			const dropped = args[1]?.onPromptDropped;
			if (reportDropTwice && dropped) {
				args[1] = {
					...args[1],
					onPromptDropped: () => {
						dropped();
						dropped();
					},
				};
			}
			const sent = promptCustomMessage(...args);
			taken.resolve({ sent });
			return sent;
		});
		return taken.promise;
	}

	/** Resolves once a model turn's claim begins; with `release`, the claim waits for it before it goes on. */
	function watchClaim(release?: Promise<void>): Promise<void> {
		const reached = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			reached.resolve();
			if (!release) return claim.apply(this, args);
			return wait(release, "the first prompt's claim to be released").then(() => claim.apply(this, args));
		});
		return reached.promise;
	}

	/** Holds the first image normalization that has images until `release`; resolves once it began. */
	function holdImages(release: Promise<void>): Promise<void> {
		const reached = Promise.withResolvers<void>();
		const normalize = imageLoading.normalizeModelContextImages;
		let held = false;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (...args) => {
			if (!held && args[0]?.length) {
				held = true;
				reached.resolve();
				await wait(release, "the skill image's normalization to be released");
			}
			return normalize(...args);
		});
		return reached.promise;
	}

	/** A registered skill whose load fails: once `failLoad` settles when given, at once otherwise. */
	function failingSkill(mode: InteractiveMode, session: AgentSession, failLoad?: Promise<void>) {
		mode.skillCommands.set(`skill:${failedName}`, {
			name: failedName,
			description: "",
			filePath: path.join(tempDir.path(), `${failedName}.md`),
			baseDir: tempDir.path(),
			source: "test",
		});
		const buildSkill = session.buildUserSkillPrompt.bind(session);
		vi.spyOn(session, "buildUserSkillPrompt").mockImplementation(async (skill, input) => {
			if (skill.name !== failedName) return buildSkill(skill, input);
			if (failLoad) await wait(failLoad, "the later skill's load to fail");
			throw new Error(`Cannot load ${failedName}`);
		});
		return { text: `/skill:${failedName}`, mode: "steer" } satisfies CompactionQueuedMessage;
	}

	it.each([
		{
			title: "returns the first skill of a flush that does not roll back, with its image, when a branch drops it",
			reportDropTwice: false,
		},
		{ title: "returns that first skill once when the branch reports its drop twice", reportDropTwice: true },
	])(
		"$title",
		async ({ reportDropTwice }) =>
			withBranch(async ({ mode, session, mock, hold, install, pending }) => {
				await hold();
				const image = pngImage();
				const skill = queueSkill(mode, image);
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				const first = nextCustomPrompt(session, reportDropTwice);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: false }));
				const { sent } = await wait(first, "the first skill to reach the session before the branch moves");
				await install();
				expect(await wait(sent, "the branch to drop the first skill")).toBe(false);
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.editor.getExpandedText()).toBe(skill.text);
				expect(mode.editor.pendingImages).toEqual([image]);
				expect(mode.compactionQueuedMessages).toEqual([]);
				expect(handback).toHaveBeenCalledTimes(1);
			}),
		30_000,
	);

	it(
		"returns a dropped compaction-queued skill ahead of a draft typed meanwhile, with both images",
		async () =>
			withBranch(async ({ mode, session, mock, hold, install, pending }) => {
				await hold();
				const image = pngImage();
				const draftImage = pngImage();
				const draftText = "A newer draft I want to keep";
				const draftLink = "file:///tmp/draft-image.png";
				// The skill first, its image now the second one; then the draft, whose image keeps its number and link.
				const expected = shownText(mode, `${skillInput} [Image #2]\n\n${draftText} [Image #1]`, [
					draftImage,
					image,
				]);
				queueSkill(mode, image);
				setDraft(mode, `${draftText} [Image #1]`, [draftImage], [draftLink]);
				const skill = nextCustomPrompt(session);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: true }));
				const { sent } = await wait(skill, "the skill to reach the session before the branch moves");
				await install();
				expect(await wait(sent, "the branch to drop the skill")).toBe(false);
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.editor.getExpandedText()).toBe(expected);
				expect(mode.editor.pendingImages).toHaveLength(2);
				expect(mode.editor.pendingImages[0]).toBe(draftImage);
				expect(mode.editor.pendingImages[1]).toBe(image);
				expect(mode.editor.pendingImageLinks[0]).toBe(draftLink);
				expect(mode.compactionQueuedMessages).toEqual([]);
			}),
		30_000,
	);

	it.each([
		{
			title: "returns a plain first prompt and a skill a branch drops from one compaction flush in batch order",
			skillDroppedFirst: false,
		},
		{
			title: "keeps that batch order when the branch drops the skill before the first prompt",
			skillDroppedFirst: true,
		},
	])(
		"$title",
		async ({ skillDroppedFirst }) =>
			withBranch(async ({ mode, session, mock, hold, install, pending, releases }) => {
				await hold();
				const image = pngImage();
				const expected = shownText(mode, `Typed first\n\n${skillInput} [Image #1]`, [image]);
				mode.queueCompactionMessage("Typed first", "steer");
				queueSkill(mode, image);
				const restore = mode.restoreDroppedPrompt.bind(mode);
				const firstBack = Promise.withResolvers<void>();
				const bothBack = Promise.withResolvers<void>();
				const handedBack = new Set<string>();
				vi.spyOn(mode, "restoreDroppedPrompt").mockImplementation(prompt => {
					const taken = restore(prompt);
					handedBack.add(prompt.text);
					if (prompt.text === "Typed first") firstBack.resolve();
					if (handedBack.size === 2) bothBack.resolve();
					return taken;
				});
				// One of the two waits until the branch dropped the other.
				const release = Promise.withResolvers<void>();
				releases.push(() => release.resolve());
				const held = skillDroppedFirst ? watchClaim(release.promise) : holdImages(release.promise);
				const skill = nextCustomPrompt(session);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: false }));
				const { sent } = await wait(skill, "the skill to reach the session before the branch moves");
				await wait(held, skillDroppedFirst ? "the first prompt's claim" : "the skill's image normalization");
				await install();
				if (skillDroppedFirst) {
					expect(await wait(sent, "the branch to drop the skill")).toBe(false);
					release.resolve();
				} else {
					await wait(firstBack.promise, "the session to hand the dropped first prompt back");
					release.resolve();
					expect(await wait(sent, "the branch to drop the skill")).toBe(false);
				}
				await wait(bothBack.promise, "both dropped entries to be handed back");
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.editor.getExpandedText()).toBe(expected);
				expect(mode.editor.pendingImages).toEqual([image]);
				expect(mode.compactionQueuedMessages).toEqual([]);
			}),
		30_000,
	);

	it(
		"returns the first skill to the editor when a branch drops it after a rollback left it out",
		async () =>
			withBranch(async ({ mode, session, mock, hold, install, pending, releases }) => {
				await hold();
				const failLoad = Promise.withResolvers<void>();
				releases.push(() => failLoad.resolve());
				const later = failingSkill(mode, session, failLoad.promise);
				const image = pngImage();
				const draftImage = pngImage();
				const expected = shownText(mode, `${skillInput} [Image #2]\n\n${DRAFT_TEXT} [Image #1]`, [
					draftImage,
					image,
				]);
				const first = queueSkill(mode, image);
				mode.compactionQueuedMessages = [first, later];
				const restore = vi.spyOn(mode, "restoreDroppedPrompt");
				const showError = mode.showError.bind(mode);
				const rolledBack = Promise.withResolvers<void>();
				vi.spyOn(mode, "showError").mockImplementationOnce(message => {
					showError(message);
					rolledBack.resolve();
				});
				const claimed = watchClaim();
				const firstSkill = nextCustomPrompt(session, true);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: false }));
				const { sent } = await wait(firstSkill, "the first skill to reach the session before the branch moves");
				await wait(claimed, "the admitted first skill to wait at its claim");
				failLoad.resolve();
				await wait(rolledBack.promise, "the later skill's failure to roll the batch back");
				// The session owns the admitted first skill: the rollback leaves it out of the batch.
				expect(mode.compactionQueuedMessages).toEqual([later]);
				typeDraft(mode, draftImage);
				await install();
				expect(await wait(sent, "the branch to drop the first skill")).toBe(false);
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
				expect(mode.compactionQueuedMessages).toEqual([later]);
				expect(mode.editor.getExpandedText()).toBe(expected);
				expect(mode.editor.pendingImages).toHaveLength(2);
				expect(mode.editor.pendingImages[0]).toBe(draftImage);
				expect(mode.editor.pendingImages[1]).toBe(image);
				expect(mode.editor.pendingImageLinks[0]).toBe(DRAFT_LINK);
				expect(restore).toHaveBeenCalledTimes(1);
			}),
		30_000,
	);

	it(
		"adds no copy of a rolled-back first skill that Alt+Up took when a branch drops it later",
		async () =>
			withBranch(async ({ mode, session, terminal, mock, hold, install, pending, releases }) => {
				const image = pngImage();
				const releaseImage = Promise.withResolvers<void>();
				releases.push(() => releaseImage.resolve());
				const normalizing = holdImages(releaseImage.promise);
				const later = failingSkill(mode, session);
				const first = queueSkill(mode, image);
				mode.compactionQueuedMessages = [first, later];
				const showError = mode.showError.bind(mode);
				const rolledBack = Promise.withResolvers<void>();
				vi.spyOn(mode, "showError").mockImplementationOnce(message => {
					showError(message);
					rolledBack.resolve();
				});
				const claimed = watchClaim();
				const firstSkill = nextCustomPrompt(session);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: false }));
				const { sent } = await wait(firstSkill, "the first skill to reach the session");
				await wait(normalizing, "the first skill to prepare its image before it is admitted");
				await wait(rolledBack.promise, "the later skill's failure to roll the batch back");
				// Not admitted yet: the rollback keeps the first skill in the batch.
				expect(mode.compactionQueuedMessages).toEqual([first, later]);
				await hold();
				terminal.sendInput("\x1b[1;3A"); // Alt+Up
				terminal.sendInput("\x1b[1;3A"); // Alt+Up
				expect(mode.compactionQueuedMessages).toEqual([]);
				const taken = mode.editor.getExpandedText();
				expect(taken).toContain(skillInput);
				expect(mode.editor.pendingImages).toEqual([image]);
				releaseImage.resolve();
				await wait(claimed, "the first skill to be admitted and wait at its claim");
				await install();
				expect(await wait(sent, "the branch to drop the first skill")).toBe(false);
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.compactionQueuedMessages).toEqual([]);
				expect(mode.editor.getExpandedText()).toBe(taken);
				expect(mode.editor.pendingImages).toEqual([image]);
			}),
		30_000,
	);

	const EDITOR_PROMPT = "Typed and sent from the editor";

	/** Send {@link EDITOR_PROMPT} from the editor as Enter does, with `image` after its text when given. */
	function sendFromEditor(mode: InteractiveMode, pending: Promise<unknown>[], image?: ImageContent): void {
		mode.editor.setDraft(image ? `${EDITOR_PROMPT} [Image #1]` : EDITOR_PROMPT, image ? [image] : []);
		mode.editor.submit();
		pending.push(mode.waitForSubmissionDispatches());
	}

	/** Holds the next turn setup at its first step until `release`; resolves once it is held there. */
	function holdTurnSetup(release: Promise<void>): Promise<void> {
		const reached = Promise.withResolvers<void>();
		const restorePrimary = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
		vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(
			async function (this: TurnRecovery) {
				reached.resolve();
				await wait(release, "the turn setup to be released");
				return restorePrimary.call(this);
			},
		);
		return reached.promise;
	}

	it(
		"returns an editor prompt a branch drops ahead of a draft typed meanwhile, with the draft's image",
		async () =>
			withBranch(async ({ mode, session, mock, hold, install, pending }) => {
				await hold();
				const draftImage = pngImage();
				// The prompt first, then the draft, whose image keeps its number and link.
				const expected = shownText(mode, `${EDITOR_PROMPT}\n\n${DRAFT_TEXT} [Image #1]`, [draftImage]);
				const claimed = watchClaim();
				sendFromEditor(mode, pending);
				await wait(claimed, "the editor prompt to wait at its claim while the branch is held");
				typeDraft(mode, draftImage);
				await install();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForIdle(), "the branch and prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
				expect(mode.editor.getExpandedText()).toBe(expected);
				expect(mode.editor.pendingImages).toHaveLength(1);
				expect(mode.editor.pendingImages[0]).toBe(draftImage);
				expect(mode.editor.pendingImageLinks).toEqual([DRAFT_LINK]);
			}),
		30_000,
	);

	it.each([
		{
			title: "sends the newer draft with its image before returning a branch-dropped prompt",
			oldText: EDITOR_PROMPT,
		},
		{ title: "sends the newer draft with its image before returning a branch-dropped skill", oldText: skillInput },
		{
			title: "sends the newer draft with two pasted images before returning a branch-dropped prompt",
			oldText: EDITOR_PROMPT,
			imageNames: ["first shot.png", "second shot.png"],
		},
	])(
		"$title",
		async ({ oldText, imageNames = ["newer.png"] }) =>
			withBranch(async ({ mode, session, terminal, mock, hold, install, pending, releases }) => {
				const { editor } = mode;
				const imagePaths = imageNames.map(name => path.join(tempDir.path(), name).replaceAll("\\", "/"));
				const png = Buffer.from(PIXEL_PNG, "base64");
				await Promise.all(imagePaths.map(file => Bun.write(file, png)));
				await hold();
				const claimed = watchClaim();
				editor.setDraft(oldText);
				editor.submit();
				pending.push(mode.waitForSubmissionDispatches());
				await wait(claimed, "the old input to wait at its claim while the branch is held");

				const loading = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				releases.push(() => release.resolve());
				const loadImage = imageLoading.loadImageInput;
				vi.spyOn(imageLoading, "loadImageInput").mockImplementation(async options => {
					if (options.path === imagePaths.at(-1)) {
						loading.resolve();
						await wait(release.promise, "the last pasted image load to resume");
					}
					return loadImage(options);
				});
				editor.setDraft(`${DRAFT_TEXT} `);
				const pasted = imagePaths.map(file => `"${file}"`).join("\n");
				terminal.sendInput(`\x1b[200~${pasted}\x1b[201~`);
				await wait(loading.promise, "the real editor paste to start loading its last image");
				expect(editor.pendingImages).toHaveLength(imagePaths.length - 1);
				terminal.sendInput("\r");
				expect(editor.pasteInFlight).toBe(true);
				const drained = editor.whenPasteInputDrained();
				const draft = editor.getExpandedText();

				await install();
				await wait(Promise.all(pending), "the old input's dispatch to settle");
				await wait(session.waitForIdle(), "the branch and drop events to settle");
				const beforeLoad = editor.getExpandedText();
				expect(mock.calls).toEqual([]);

				release.resolve();
				await wait(drained, "the paste to finish and replay Enter");
				const sent = mode.waitForSubmissionDispatches();
				pending.push(sent);
				await wait(sent, "the newer submission's dispatch to settle");
				await wait(session.waitForIdle(), "the newer submission's turn to finish");

				expect(mock.calls).toHaveLength(1);
				const messages = mock.calls[0]?.context.messages;
				const content = messages?.findLast(message => message.role === "user")?.content;
				expect(content).toEqual([
					expect.objectContaining({ type: "text", text: expect.stringContaining(DRAFT_TEXT) }),
					...imagePaths.map(() => expect.objectContaining({ type: "image", data: expect.stringMatching(/.+/) })),
				]);
				expect(JSON.stringify(messages)).not.toContain(oldText);
				expect(beforeLoad).toBe(draft);
				expect(editor.getExpandedText()).toBe(oldText);
				expect(editor.pendingImages).toEqual([]);
			}),
		30_000,
	);

	it.each([
		{
			title: "returns a branch-dropped prompt with its image after a newer pasted prompt leaves its input hook",
			newerText: DRAFT_TEXT,
			modelText: DRAFT_TEXT,
		},
		{
			title: "returns a branch-dropped prompt with its image after a newer pasted skill leaves its input hook",
			newerText: skillInput,
			modelText: "arg1 arg2",
		},
	])(
		"$title",
		async ({ newerText, modelText }) => {
			const hookEntered = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			await withBranch(
				async ({ mode, session, terminal, mock, hold, install, pending, releases }) => {
					const { editor } = mode;
					const imagePath = path.join(tempDir.path(), "newer.png").replaceAll("\\", "/");
					const png =
						"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
					await Bun.write(imagePath, Buffer.from(png, "base64"));
					const oldImage = pngImage();
					const oldDraft = shownText(mode, `${EDITOR_PROMPT} [Image #1]`, [oldImage]);
					await hold();
					const claimed = watchClaim();
					sendFromEditor(mode, pending, oldImage);
					await wait(claimed, "the older prompt to wait at its claim while the branch is held");

					const loading = Promise.withResolvers<void>();
					const releaseImage = Promise.withResolvers<void>();
					releases.push(
						() => releaseImage.resolve(),
						() => releaseHook.resolve(),
					);
					const loadImage = imageLoading.loadImageInput;
					vi.spyOn(imageLoading, "loadImageInput").mockImplementation(async options => {
						if (options.path === imagePath) {
							loading.resolve();
							await wait(releaseImage.promise, "the pasted image load to resume");
						}
						return loadImage(options);
					});
					editor.setDraft(`${newerText} `);
					terminal.sendInput(`\x1b[200~"${imagePath}"\x1b[201~`);
					await wait(loading.promise, "the editor paste to start loading the image");
					terminal.sendInput("\r");
					expect(editor.pasteInFlight).toBe(true);
					const drained = editor.whenPasteInputDrained();
					releaseImage.resolve();
					await wait(drained, "the paste to finish and replay Enter");
					await wait(hookEntered.promise, "the replayed submission to enter its input hook");
					expect(editor.pasteInFlight).toBe(false);
					const [newerImage] = editor.pendingImages;
					if (!newerImage) throw new Error("Expected the pasted image in the editor");
					expect(newerImage.data).not.toBe(oldImage.data);

					const dropped = Promise.withResolvers<void>();
					const restoreDroppedPrompt = mode.restoreDroppedPrompt.bind(mode);
					const handBack = vi.spyOn(mode, "restoreDroppedPrompt").mockImplementation(prompt => {
						const accepted = restoreDroppedPrompt(prompt);
						dropped.resolve();
						return accepted;
					});
					await install();
					await wait(dropped.promise, "the branch to report the older prompt's drop");
					expect(mock.calls).toEqual([]);
					const imagesDuringHook = [...editor.pendingImages];
					releaseHook.resolve();
					await wait(Promise.all(pending), "both editor submissions to settle");
					await wait(session.waitForIdle(), "the newer submission's turn to finish");

					expect(mock.calls).toHaveLength(1);
					const messages = mock.calls[0]?.context.messages;
					expect(messages?.findLast(message => message.role === "user")?.content).toEqual([
						expect.objectContaining({ type: "text", text: expect.stringContaining(modelText) }),
						expect.objectContaining({ type: "image", data: newerImage.data }),
					]);
					expect(JSON.stringify(messages)).not.toContain(EDITOR_PROMPT);
					expect(handBack).toHaveBeenCalledTimes(1);
					expect(editor.pendingImages).toEqual([oldImage]);
					expect(editor.getExpandedText()).toBe(oldDraft);
					expect(imagesDuringHook).toEqual([newerImage]);
				},
				pi => {
					pi.on("input", async event => {
						if (!event.text.startsWith(newerText)) return;
						hookEntered.resolve();
						await wait(releaseHook.promise, "the replayed submission's input hook to resume");
					});
				},
			);
		},
		30_000,
	);

	it("returns queued compaction on loop Esc while a newer prompt waits in its input hook", async () => {
		const loopStarted = Promise.withResolvers<void>();
		const finishLoop = Promise.withResolvers<void>();
		const hookEntered = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		await withBranch(
			async ({ mode, session, terminal, mock, pending, releases }) => {
				releases.push(finishLoop.resolve, releaseHook.resolve);
				mock.push(async () => {
					loopStarted.resolve();
					await wait(finishLoop.promise, "the loop response to finish");
					return { content: ["Loop response"] };
				});
				const { editor } = mode;
				const input = mode.getUserInput();
				const turn = input.then(next => submitInteractiveInput(mode, session, next));
				pending.push(turn);
				editor.setDraft("/loop Run the loop");
				editor.submit();
				await wait(loopStarted.promise, "the loop to reach the model");

				editor.setDraft("/compact");
				terminal.sendInput("\x1b[13;5u"); // Ctrl+Enter
				await wait(mode.waitForSubmissionDispatches(), "the compaction request to queue");
				expect(mode.yieldCompaction?.text).toBe("/compact");

				editor.setDraft(DRAFT_TEXT);
				editor.submit();
				const newer = mode.waitForSubmissionDispatches();
				pending.push(newer);
				await wait(hookEntered.promise, "the newer prompt to enter its input hook");
				terminal.sendInput("\x1b"); // Esc
				expect(mode.loopModePaused).toBe(true);
				expect(mode.yieldCompaction).toBeUndefined();
				expect(editor.getExpandedText()).toBe("/compact");
				terminal.sendInput(" soft");
				expect(editor.getExpandedText()).toBe("/compact soft");

				finishLoop.resolve();
				await wait(turn, "the interrupted loop turn to settle");
				await wait(session.waitForIdle(), "the stop to finish");
				releaseHook.resolve();
				await wait(newer, "the newer prompt to settle");

				expect(mock.calls).toHaveLength(2);
				expect(mock.calls[1]?.context.messages.findLast(message => message.role === "user")?.content).toEqual([
					{ type: "text", text: DRAFT_TEXT },
				]);
				expect(editor.getExpandedText()).toBe("/compact soft");
			},
			pi => {
				pi.on("input", async event => {
					if (event.text !== DRAFT_TEXT) return;
					hookEntered.resolve();
					await wait(releaseHook.promise, "the newer prompt's input hook to resume");
				});
			},
		);
	}, 30_000);

	it("returns queued compaction after a user stop waits for Enter replayed by an image paste", async () => {
		const hookEntered = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		await withBranch(
			async ({ mode, session, terminal, mock, pending, releases }) => {
				const turnStarted = Promise.withResolvers<void>();
				const finishTurn = Promise.withResolvers<void>();
				const loading = Promise.withResolvers<void>();
				const releaseImage = Promise.withResolvers<void>();
				releases.push(finishTurn.resolve, releaseImage.resolve, releaseHook.resolve);
				mock.push(async () => {
					turnStarted.resolve();
					await wait(finishTurn.promise, "the interrupted response to finish");
					return { content: ["Interrupted response"], delayMs: 1 };
				});
				const turn = session.prompt("Run until stopped", { origin: "outside" });
				pending.push(turn);
				await wait(turnStarted.promise, "the active turn to reach the model");

				const { editor } = mode;
				editor.setDraft("/compact");
				terminal.sendInput("\x1b[13;5u"); // Ctrl+Enter
				await wait(mode.waitForSubmissionDispatches(), "the compaction request to queue");
				expect(mode.yieldCompaction?.text).toBe("/compact");

				const imagePath = path.join(tempDir.path(), "held.png").replaceAll("\\", "/");
				await Bun.write(imagePath, Buffer.from(PIXEL_PNG, "base64"));
				const loadImage = imageLoading.loadImageInput;
				vi.spyOn(imageLoading, "loadImageInput").mockImplementation(async options => {
					if (options.path === imagePath) {
						loading.resolve();
						await wait(releaseImage.promise, "the pasted image load to resume");
					}
					return loadImage(options);
				});
				editor.setDraft(`${DRAFT_TEXT} `);
				terminal.sendInput(`\x1b[200~"${imagePath}"\x1b[201~`);
				await wait(loading.promise, "the editor paste to start loading the image");
				terminal.sendInput("\r");
				expect(editor.pasteInFlight).toBe(true);
				const drained = editor.whenPasteInputDrained();

				const settling = Promise.withResolvers<void>();
				const restore = mode.restoreCompactionQueueToEditor.bind(mode);
				const handBack = vi.spyOn(mode, "restoreCompactionQueueToEditor").mockImplementation(reason => {
					restore(reason);
					settling.resolve();
				});
				const abort = session.abort({ reason: USER_INTERRUPT_LABEL });
				pending.push(abort);
				finishTurn.resolve();
				await wait(settling.promise, "the user-stopped run to return its queued compaction");
				await wait(abort, "the stop to finish");
				expect(handBack).toHaveBeenCalledWith("run-stopped");
				expect(editor.pasteInFlight).toBe(true);
				expect(mode.yieldCompaction).toBeUndefined();

				releaseImage.resolve();
				await wait(drained, "the paste to finish and replay Enter");
				const newer = mode.waitForSubmissionDispatches();
				pending.push(newer);
				await wait(hookEntered.promise, "the replayed Enter to enter its input hook");
				expect(editor.getExpandedText()).toBe("");
				expect(mock.calls).toHaveLength(1);

				releaseHook.resolve();
				await wait(newer, "the replayed prompt to settle");
				expect(editor.getExpandedText()).toBe("/compact");
				expect(mock.calls).toHaveLength(2);
				const content = mock.calls[1]?.context.messages.findLast(message => message.role === "user")?.content;
				expect(content).toEqual([
					expect.objectContaining({ type: "text", text: expect.stringContaining(DRAFT_TEXT) }),
					expect.objectContaining({ type: "image", data: expect.stringMatching(/.+/) }),
				]);
				const image = Array.isArray(content) ? content[1] : undefined;
				expect(image?.type === "image" ? imageAttachmentSource(image)?.path : undefined).toBe(imagePath);
			},
			pi => {
				pi.on("input", async event => {
					if (!event.text.startsWith(DRAFT_TEXT)) return;
					hookEntered.resolve();
					await wait(releaseHook.promise, "the replayed submission's input hook to resume");
				});
			},
		);
	}, 30_000);

	it.each([
		{
			title: "returns queued compaction on a session switch while a newer prompt waits in its input hook",
			move: "switch",
		},
		{
			title: "returns queued compaction on a tree move while a newer prompt waits in its input hook",
			move: "tree",
		},
		{
			title: "waits for a newer prompt's input hook before returning queued compaction after a branch",
			move: "branch",
		},
	] as const)(
		"$title",
		async ({ move }) => {
			const hookEntered = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			await withBranch(
				async ({ mode, session, terminal, mock, firstEntryId, hold, install, pending, releases }) => {
					const turnStarted = Promise.withResolvers<void>();
					const finishTurn = Promise.withResolvers<void>();
					releases.push(finishTurn.resolve, releaseHook.resolve);
					const manager = session.sessionManager;
					const originalId = manager.getSessionId();
					mock.push(async () => {
						turnStarted.resolve();
						await wait(finishTurn.promise, "the active response to finish");
						return { content: ["First response"] };
					});
					const turn = session.prompt("Run before the transition", { origin: "outside" });
					pending.push(turn);
					await wait(turnStarted.promise, "the active turn to reach the model");

					const { editor } = mode;
					editor.setDraft("/compact");
					terminal.sendInput("\x1b[13;5u"); // Ctrl+Enter
					await wait(mode.waitForSubmissionDispatches(), "the compaction request to queue");
					expect(mode.yieldCompaction?.text).toBe("/compact");

					editor.setDraft(DRAFT_TEXT);
					editor.submit();
					const newer = mode.waitForSubmissionDispatches();
					pending.push(newer);
					await wait(hookEntered.promise, "the newer prompt to enter its input hook");
					finishTurn.resolve();
					await wait(turn, "the active turn to settle");
					expect(mode.yieldCompaction?.text).toBe("/compact");

					if (move === "branch") {
						await hold();
						await install();
						await wait(mode.renderInitialMessages({ clearTerminalHistory: true }), "the branch to render");
					} else if (move === "tree") {
						const command = session.extensionRunner?.createCommandContext();
						if (!command) throw new Error("Expected an interactive extension command context");
						expect(await wait(command.navigateTree(firstEntryId), "the tree move to render")).toEqual({
							cancelled: false,
						});
						expect(manager.getSessionId()).toBe(originalId);
						expect(manager.getLeafId()).toBeNull();
					} else {
						await wait(mode.handleNewCommand(), "the new session to render");
						expect(manager.getSessionId()).not.toBe(originalId);
					}

					expect(mode.yieldCompaction).toBeUndefined();
					expect(mock.calls).toHaveLength(1);
					expect(editor.getExpandedText()).toBe(move === "branch" ? "" : "/compact");

					releaseHook.resolve();
					await wait(newer, "the newer prompt to settle");
					expect(mock.calls).toHaveLength(2);
					expect(mock.calls[1]?.context.messages.findLast(message => message.role === "user")?.content).toEqual([
						{ type: "text", text: DRAFT_TEXT },
					]);
					expect(editor.getExpandedText()).toBe("/compact");
				},
				pi => {
					pi.on("input", async event => {
						if (event.text !== DRAFT_TEXT) return;
						hookEntered.resolve();
						await wait(releaseHook.promise, "the newer prompt's input hook to resume");
					});
				},
			);
		},
		30_000,
	);

	it.each([
		{
			title: "returns an editor skill and its image a branch drops ahead of a draft typed meanwhile",
			followUp: false,
		},
		{
			title: "returns an editor skill and its follow-up a branch drops ahead of a draft typed meanwhile, in order",
			followUp: true,
		},
	])(
		"$title",
		async ({ followUp }) =>
			withBranch(async ({ mode, session, mock, hold, install, pending }) => {
				await hold();
				const image = pngImage();
				const draftImage = pngImage();
				const followUpText = "Check the outcome next";
				const skillText = `${skillInput} [Image #1]`;
				// The skill and any follow-up first, the skill's image now the second one; then the draft, whose image
				// keeps its number and link.
				const returnedSkill = `${skillInput} [Image #2]`;
				const returned = followUp ? formatQueueShorthand([returnedSkill, followUpText]) : returnedSkill;
				const expected = shownText(mode, `${returned}\n\n${DRAFT_TEXT} [Image #1]`, [draftImage, image]);
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				const claimed = watchClaim();
				if (followUp) {
					// The editor hands a skill with follow-ups to the interactive input loop, which runs it.
					const input = wait(mode.getUserInput(), "the skill and its follow-up to reach the input loop");
					pending.push(input.then(next => submitInteractiveInput(mode, session, next)));
				}
				mode.editor.setDraft(followUp ? formatQueueShorthand([skillText, followUpText]) : skillText, [image]);
				mode.editor.submit();
				pending.push(mode.waitForSubmissionDispatches());
				await wait(claimed, "the editor skill to wait at its claim while the branch is held");
				typeDraft(mode, draftImage);
				await install();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
				expect(handback).toHaveBeenCalledTimes(1);
				expect(mode.editor.getExpandedText()).toBe(expected);
				expect(mode.editor.pendingImages).toHaveLength(2);
				expect(mode.editor.pendingImages[0]).toBe(draftImage);
				expect(mode.editor.pendingImages[1]).toBe(image);
				expect(mode.editor.pendingImageLinks[0]).toBe(DRAFT_LINK);
			}),
		30_000,
	);

	// No branch here: these drops never go ahead of a draft typed meanwhile, so the editor keeps that draft alone.
	it.each([
		{
			title: "keeps only a draft typed meanwhile when an abort drops an editor prompt while its image is prepared",
			holdPrompt: holdImages,
			drop: (session: AgentSession) => session.abort({ reason: USER_INTERRUPT_LABEL }),
		},
		{
			title: "keeps only a draft typed meanwhile when an abort drops an editor prompt in its turn setup",
			holdPrompt: holdTurnSetup,
			drop: (session: AgentSession) => session.abort({ reason: USER_INTERRUPT_LABEL }),
		},
		{
			title: "keeps only a draft typed meanwhile when the cost cap refuses an editor prompt in its turn setup",
			holdPrompt: holdImages,
			drop: async (session: AgentSession) => {
				vi.spyOn(session.costGate, "check").mockReturnValue({ spent: 2, cap: 1, message: "Cost cap reached" });
			},
		},
	])(
		"$title",
		async ({ holdPrompt, drop }) =>
			withBranch(async ({ mode, session, mock, pending, releases }) => {
				const release = Promise.withResolvers<void>();
				releases.push(() => release.resolve());
				const held = holdPrompt(release.promise);
				sendFromEditor(mode, pending, pngImage());
				await wait(held, "the editor prompt to be held before it is dropped");
				const draftImage = pngImage();
				typeDraft(mode, draftImage);
				const expected = mode.editor.getExpandedText();
				await wait(drop(session), "the drop to be set up");
				release.resolve();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForIdle(), "the prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.editor.getExpandedText()).toBe(expected);
				expect(mode.editor.pendingImages).toHaveLength(1);
				expect(mode.editor.pendingImages[0]).toBe(draftImage);
				expect(mode.editor.pendingImageLinks).toEqual([DRAFT_LINK]);
			}),
		30_000,
	);

	it.each([
		{
			title: "does not return an aborted prompt after Enter waits for an image",
			imageNames: ["newer.png"],
		},
		{
			title: "does not return an aborted prompt after Enter waits for two pasted images",
			imageNames: ["first shot.png", "second shot.png"],
		},
	])(
		"$title",
		async ({ imageNames }) =>
			withBranch(async ({ mode, session, terminal, mock, pending, releases }) => {
				const { editor } = mode;
				const imagePaths = imageNames.map(name => path.join(tempDir.path(), name).replaceAll("\\", "/"));
				const png = Buffer.from(PIXEL_PNG, "base64");
				await Promise.all(imagePaths.map(file => Bun.write(file, png)));

				const releaseSetup = Promise.withResolvers<void>();
				releases.push(() => releaseSetup.resolve());
				const settingUp = holdTurnSetup(releaseSetup.promise);
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				sendFromEditor(mode, pending);
				await wait(settingUp, "the old prompt to reach turn setup");

				const loading = Promise.withResolvers<void>();
				const releaseImage = Promise.withResolvers<void>();
				releases.push(() => releaseImage.resolve());
				const loadImage = imageLoading.loadImageInput;
				vi.spyOn(imageLoading, "loadImageInput").mockImplementation(async options => {
					if (options.path === imagePaths.at(-1)) {
						loading.resolve();
						await wait(releaseImage.promise, "the last pasted image load to resume");
					}
					return loadImage(options);
				});
				editor.setDraft(`${DRAFT_TEXT} `);
				const pasted = imagePaths.map(file => `"${file}"`).join("\n");
				terminal.sendInput(`\x1b[200~${pasted}\x1b[201~`);
				await wait(loading.promise, "the real editor paste to start loading its last image");
				expect(editor.pendingImages).toHaveLength(imagePaths.length - 1);
				terminal.sendInput("\r");
				expect(editor.pasteInFlight).toBe(true);
				const drained = editor.whenPasteInputDrained();
				const draft = editor.getExpandedText();

				await wait(session.abort({ reason: USER_INTERRUPT_LABEL }), "the old prompt to be aborted");
				releaseSetup.resolve();
				await wait(Promise.all(pending), "the old submission's dispatch to settle");
				await wait(session.waitForAdmittedSubmissions(), "the session to report the aborted prompt");
				expect(handback).toHaveBeenCalledTimes(1);
				expect(handback.mock.calls[0]?.[0].text).toBe(EDITOR_PROMPT);
				expect(handback.mock.calls[0]?.[0].branchDropped).toBeUndefined();
				expect(editor.getExpandedText()).toBe(draft);
				expect(mock.calls).toEqual([]);

				releaseImage.resolve();
				await wait(drained, "the paste to finish and replay Enter");
				const sent = mode.waitForSubmissionDispatches();
				pending.push(sent);
				await wait(sent, "the newer submission's dispatch to settle");
				await wait(session.waitForIdle(), "the newer submission's turn to finish");

				expect(mock.calls).toHaveLength(1);
				const messages = mock.calls[0]?.context.messages;
				expect(messages?.findLast(message => message.role === "user")?.content).toEqual([
					expect.objectContaining({ type: "text", text: expect.stringContaining(DRAFT_TEXT) }),
					...imagePaths.map(() => expect.objectContaining({ type: "image", data: expect.stringMatching(/.+/) })),
				]);
				expect(JSON.stringify(messages)).not.toContain(EDITOR_PROMPT);
				expect(editor.getExpandedText()).toBe("");
				expect(editor.pendingImages).toEqual([]);
				expect(handback.mock.results[0]?.value).toBe(false);
			}),
		30_000,
	);

	it(
		"returns an aborted prompt to an empty editor when the drop is reported",
		async () =>
			withBranch(async ({ mode, session, mock, pending, releases }) => {
				const releaseSetup = Promise.withResolvers<void>();
				releases.push(() => releaseSetup.resolve());
				const settingUp = holdTurnSetup(releaseSetup.promise);
				const restore = mode.restoreDroppedPrompt.bind(mode);
				const restored = Promise.withResolvers<{ accepted: boolean; text: string }>();
				vi.spyOn(mode, "restoreDroppedPrompt").mockImplementationOnce(prompt => {
					const accepted = restore(prompt);
					restored.resolve({ accepted, text: mode.editor.getExpandedText() });
					return accepted;
				});
				sendFromEditor(mode, pending);
				await wait(settingUp, "the prompt to reach turn setup");
				expect(mode.editor.getExpandedText()).toBe("");

				await wait(session.abort({ reason: USER_INTERRUPT_LABEL }), "the prompt to be aborted");
				releaseSetup.resolve();
				expect(await wait(restored.promise, "the drop to be reported")).toEqual({
					accepted: true,
					text: EDITOR_PROMPT,
				});
				expect(mock.calls).toEqual([]);
			}),
		30_000,
	);

	it(
		"keeps only the editor draft when an image-preparation abort follows a failed first-entry branch",
		async () =>
			withBranch(async ({ mode, session, mock, firstEntryId, pending, releases }) => {
				const { sessionManager: manager } = session;
				const oldId = manager.getSessionId();
				const admitted = Promise.withResolvers<void>();
				const resumeAdmission = Promise.withResolvers<void>();
				const resumeImages = Promise.withResolvers<void>();
				releases.push(resumeAdmission.resolve, resumeImages.resolve);
				const prompt = session.prompt.bind(session);
				vi.spyOn(session, "prompt").mockImplementationOnce((...args) => {
					// The editor loads deferred extensions too. Hold only the session's admission.
					session.setDeferredExtensionLoader(async () => {
						admitted.resolve();
						await resumeAdmission.promise;
					});
					return prompt(...args);
				});
				sendFromEditor(mode, pending, pngImage());
				await wait(admitted.promise, "the editor prompt to take its branch stamp and wait in admission");

				const failure = new Error("Cannot close the old session writer");
				vi.spyOn(manager, "newSession").mockRejectedValueOnce(failure);
				const branched = session.branch(firstEntryId).catch((error: unknown) => error);
				pending.push(branched);
				expect(await wait(branched, "the first-entry branch to fail")).toBe(failure);
				expect(manager.getSessionId()).toBe(oldId);

				const normalizing = holdImages(resumeImages.promise);
				resumeAdmission.resolve();
				await wait(normalizing, "the editor prompt to prepare its image after the failed branch");
				const draftImage = pngImage();
				typeDraft(mode, draftImage);
				const expected = mode.editor.getExpandedText();
				await wait(session.abort({ reason: USER_INTERRUPT_LABEL }), "the abort to settle");
				resumeImages.resolve();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForAdmittedSubmissions(), "the session to report the aborted prompt");
				await wait(session.waitForIdle(), "the prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.editor.getExpandedText()).toBe(expected);
				expect(mode.editor.pendingImages).toEqual([draftImage]);
				expect(mode.editor.pendingImageLinks).toEqual([DRAFT_LINK]);
			}),
		30_000,
	);

	// What the editor then shows is up to its failed-submission path; this row pins only that the session hands the
	// refused prompt back without the branch mark, so an editor holding a draft refuses it.
	it(
		"an editor prompt the API key preflight refuses carries no branch mark",
		async () =>
			withBranch(async ({ mode, session, mock, pending, releases }) => {
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				const release = Promise.withResolvers<void>();
				releases.push(() => release.resolve());
				const held = holdImages(release.promise);
				sendFromEditor(mode, pending, pngImage());
				await wait(held, "the editor prompt to prepare its image");
				typeDraft(mode, pngImage());
				vi.spyOn(session.modelRegistry, "getApiKey").mockResolvedValue(undefined);
				release.resolve();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForIdle(), "the prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(handback).toHaveBeenCalledTimes(1);
				const dropped = handback.mock.calls[0]?.[0];
				expect(dropped?.text).toContain(EDITOR_PROMPT);
				expect(dropped?.branchDropped).toBeUndefined();
				expect(handback.mock.results[0]?.value).toBe(false);
			}),
		30_000,
	);
});

interface SessionFixture {
	tempDir: TempDir;
	authStorage: AuthStorage;
	session: AgentSession;
}

async function createRealSession(options?: {
	agent?: Omit<AgentOptions, "initialState">;
	extensionFactory?: ExtensionFactory;
	persisted?: boolean;
	settings?: Settings;
}): Promise<SessionFixture> {
	const tempDir = TempDir.createSync("@pi-skill-queue-real-");
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");

	const agent = new Agent({
		...options?.agent,
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools: [],
			messages: [],
		},
	});
	const sessionManager = options?.persisted
		? SessionManager.create(tempDir.path(), tempDir.path())
		: SessionManager.inMemory();
	let extensionRunner: ExtensionRunner | undefined;
	if (options?.extensionFactory) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			options.extensionFactory,
			tempDir.path(),
			new EventBus(),
			runtime,
			"skill-queue-test",
		);
		extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
	}
	const session = new AgentSession({
		agent,
		sessionManager,
		extensionRunner,
		settings: options?.settings ?? Settings.isolated(),
		modelRegistry,
	});

	return { tempDir, authStorage, session };
}

function queueCustomSteer(session: AgentSession, chip: string, content = "skill body"): void {
	session.agent.steer({
		role: "custom",
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content,
		display: true,
		attribution: "user",
		details: {
			name: "foo",
			path: "/s.md",
			args: "bar",
			lineCount: 1,
			__queueChipText: chip,
		} satisfies SkillPromptDetails,
		timestamp: Date.now(),
	});
}

function queueAdvisorSteer(session: AgentSession, note = "consider X"): void {
	session.agent.steer({
		role: "custom",
		customType: "advisor",
		content: `Advisor:\n- [blocker] ${note}`,
		display: true,
		attribution: "agent",
		details: { notes: [{ note, severity: "blocker" }] },
		timestamp: Date.now(),
	});
}

/** Mirror a hidden magic-keyword companion notice (`display:false`, `attribution:"user"`). */
function queueMagicCompanion(session: AgentSession, customType = "ultrathink-notice"): void {
	session.agent.steer({
		role: "custom",
		customType,
		content: "hidden notice",
		display: false,
		attribution: "user",
		details: {},
		timestamp: Date.now(),
	});
}

/** Mirror a steered user prompt (`AgentSession.#queueUserMessage(..., "steer")`). */
function queueUserSteer(session: AgentSession, text: string): void {
	session.agent.steer({
		role: "user",
		content: [{ type: "text", text }],
		steering: true,
		attribution: "user",
		timestamp: Date.now(),
	});
}

describe("AgentSession derived queued custom display", () => {
	let fixture: SessionFixture | undefined;

	afterEach(async () => {
		if (fixture) {
			await fixture.session.dispose();
			fixture.authStorage.close();
			fixture.tempDir.removeSync();
			fixture = undefined;
		}
		vi.restoreAllMocks();
	});

	it("derives queued custom chip text directly from the agent steering queue", async () => {
		fixture = await createRealSession();
		const { session } = fixture;

		queueCustomSteer(session, "/skill:foo bar");

		expect(session.getQueuedMessages().steering).toEqual(["/skill:foo bar"]);
		expect(session.queuedMessageCount).toBe(1);
	});

	it("excludes display-suppressed custom messages from chips/count and never restores them", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		session.agent.steer({
			role: "custom",
			customType: "internal",
			content: "hidden",
			display: false,
			details: { __queueChipText: "hidden" },
			timestamp: Date.now(),
		});

		expect(session.getQueuedMessages().steering).toEqual([]);
		expect(session.queuedMessageCount).toBe(0);
		// Plain Alt+Up dequeue restores nothing AND preserves the hidden steer for the
		// continuing stream — it isn't the user's draft.
		expect(session.clearQueue().steering).toEqual([]);
		expect(session.agent.hasQueuedMessages()).toBe(true);
		// Esc+abort drops it so abort()'s stranded-message drain can't auto-resume the
		// run the user just interrupted (the drain gate is agent.hasQueuedMessages()).
		expect(session.clearQueue({ forInterrupt: true }).steering).toEqual([]);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("never restores a visible agent-authored custom steer; preserves on dequeue, records on interrupt", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		// An IRC aside / extension/hook notice: visible, but agent-authored — editing it
		// makes no sense, so it must not ride the Esc/Alt+Up editor-restore path.
		const steer = () =>
			session.agent.steer({
				role: "custom",
				customType: "irc",
				content: "peer pinged you",
				display: true,
				attribution: "agent",
				details: {},
				timestamp: Date.now(),
			});
		steer();

		expect(session.getQueuedMessages().steering).toEqual([]);
		// popLast leaves the agent steer untouched (not user-restorable)...
		expect(session.popLastQueuedMessage()).toBeUndefined();
		expect(session.agent.peekSteeringQueue()).toHaveLength(1);
		// ...plain dequeue restores nothing but PRESERVES the extension steer (not lost)...
		expect(session.clearQueue().steering).toEqual([]);
		expect(session.agent.peekSteeringQueue()).toHaveLength(1);
		// ...and Esc+abort records it in the transcript instead (no auto-resume leftover, not lost).
		expect(session.clearQueue({ forInterrupt: true }).steering).toEqual([]);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(session.agent.state.messages).toMatchObject([{ role: "custom", content: "peer pinged you" }]);
	});

	it("counts a queued advisor card as pending work but keeps it out of chips and restore", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		queueAdvisorSteer(session, "guard the null path");

		// Advisor cards are real pending work (feeds hasPendingMessages/empty-Enter abort)...
		expect(session.queuedMessageCount).toBe(1);
		// ...but are never editable user input.
		expect(session.getQueuedMessages().steering).toEqual([]);

		// clearQueue must not surface the advisor note for editor restore, and must
		// leave the card queued so the abort/resume path still delivers it.
		const cleared = session.clearQueue();
		expect(cleared.steering).toEqual([]);
		expect(cleared.followUp).toEqual([]);
		expect(session.agent.peekSteeringQueue()).toHaveLength(1);
		expect(session.popLastQueuedMessage()).toBeUndefined();
	});

	it("clearQueue restores user messages but preserves a queued advisor card", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		queueCustomSteer(session, "/skill:foo bar");
		queueAdvisorSteer(session, "rename the symbol");

		const cleared = session.clearQueue();
		expect(cleared.steering).toEqual([{ text: "/skill:foo bar", images: undefined }]);
		// The advisor card survives in the agent-core queue; the user's message left.
		const remaining = session.agent.peekSteeringQueue();
		expect(remaining).toHaveLength(1);
		expect(remaining[0]).toMatchObject({ customType: "advisor" });
	});

	it("popLastQueuedMessage steps over an advisor card to the user message", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		queueCustomSteer(session, "/skill:foo bar");
		queueAdvisorSteer(session, "watch the race");

		expect(session.popLastQueuedMessage()?.text).toBe("/skill:foo bar");
		// Advisor card remains queued, not restored.
		const remaining = session.agent.peekSteeringQueue();
		expect(remaining).toHaveLength(1);
		expect(remaining[0]).toMatchObject({ customType: "advisor" });
	});

	it("clearQueue drops a queued magic-keyword companion with its dequeued user prompt", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		// Queue order mirrors prompt("ultrathink do X", { streamingBehavior: "steer" }):
		// the hidden companion notice queues right before the user message.
		queueMagicCompanion(session, "ultrathink-notice");
		queueUserSteer(session, "ultrathink do X");

		// The companion is display:false, so only the user prompt is displayable work.
		expect(session.queuedMessageCount).toBe(1);

		// Alt+Up bulk restore returns the user's text and leaves no orphaned companion.
		const cleared = session.clearQueue();
		expect(cleared.steering).toEqual([{ text: "ultrathink do X", images: undefined }]);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("popLastQueuedMessage drops only the popped prompt's preceding companion", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		// [ultrathink-notice, "first", orchestrate-notice, "second"].
		queueMagicCompanion(session, "ultrathink-notice");
		queueUserSteer(session, "first");
		queueMagicCompanion(session, "orchestrate-notice");
		queueUserSteer(session, "second");

		expect(session.popLastQueuedMessage()?.text).toBe("second");
		// Only the popped prompt's companion (orchestrate-notice) leaves; the earlier
		// prompt and its own companion stay intact.
		const remaining = session.agent.peekSteeringQueue();
		expect(remaining.map(m => (m.role === "custom" ? m.customType : m.role))).toEqual(["ultrathink-notice", "user"]);
	});
});

function createStubInteractiveModeContextForUiHelpers(
	session: AgentSession,
	options?: { focusedAgentId?: string; compactionQueuedMessages?: CompactionQueuedMessage[] },
) {
	let editorText = "";
	const editor: StubEditor = {
		setText(text) {
			editorText = text;
		},
		// The stub skips chip collapsing so assertions read the wire-format text.
		setCollapsedText(text) {
			editorText = text;
		},
		getText() {
			return editorText;
		},
		getExpandedText() {
			return editorText;
		},
		clearDraft(historyText?: string) {
			if (historyText !== undefined) this.addToHistory(historyText);
			this.setText("");
			this.imageLinks = undefined;
			this.pendingImages = [];
			this.pendingImageLinks = [];
		},
		addToHistory: vi.fn(),
		pendingImages: [] as ImageContent[],
		pendingImageLinks: [] as (string | undefined)[],
	};
	const pendingMessagesContainer = new Container();
	const requestRender = vi.fn();
	const requestComponentRender = vi.fn();
	const updatePendingMessagesDisplay = vi.fn();

	const ctx = {
		editor,
		ui: { requestRender, requestComponentRender },
		pendingMessagesContainer,
		session,
		viewSession: session,
		focusedAgentId: options?.focusedAgentId,
		compactionQueuedMessages: options?.compactionQueuedMessages ?? [],
		keybindings: {
			getKeys: (_action: string) => ["alt+up"],
		},
		updatePendingMessagesDisplay,
		locallySubmittedUserSignatures: new Set<string>(),
	} as unknown as InteractiveModeContext;

	return { ctx, editor, pendingMessagesContainer, requestComponentRender };
}

describe("UiHelpers / InputController against derived queued custom display", () => {
	let fixture: SessionFixture | undefined;

	beforeEach(async () => {
		const themeInstance = await getThemeByName("dark");
		expect(themeInstance).toBeDefined();
		setThemeInstance(themeInstance!);
	});

	afterEach(async () => {
		if (fixture) {
			await fixture.session.dispose();
			fixture.authStorage.close();
			fixture.tempDir.removeSync();
			fixture = undefined;
		}
		vi.restoreAllMocks();
	});

	it("renders the compact slash form for queued skills", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		queueCustomSteer(session, "/skill:test-skill arg1 arg2");

		const { ctx, pendingMessagesContainer } = createStubInteractiveModeContextForUiHelpers(session);
		const uiHelpers = new UiHelpers(ctx);
		uiHelpers.updatePendingMessagesDisplay();

		const rendered = Bun.stripANSI(pendingMessagesContainer.render(120).join("\n"));
		expect(rendered).toContain("Steering · 1");
		expect(rendered).toContain("1. /skill:test-skill arg1 arg2");
		expect(rendered).not.toContain("Steer:");
	});

	it("requests the pending-container repaint after rebuilding and clearing it", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		queueCustomSteer(session, "/skill:test-skill arg1 arg2");

		const { ctx, pendingMessagesContainer, requestComponentRender } =
			createStubInteractiveModeContextForUiHelpers(session);
		const uiHelpers = new UiHelpers(ctx);
		uiHelpers.updatePendingMessagesDisplay();

		expect(pendingMessagesContainer.children.length).toBeGreaterThan(0);
		expect(requestComponentRender).toHaveBeenNthCalledWith(1, pendingMessagesContainer);

		session.clearQueue();
		uiHelpers.updatePendingMessagesDisplay();

		expect(pendingMessagesContainer.children).toHaveLength(0);
		expect(requestComponentRender).toHaveBeenNthCalledWith(2, pendingMessagesContainer);
	});

	it("does not advertise main compaction messages in a focused subagent view", async () => {
		fixture = await createRealSession();
		const compactionQueuedMessages: CompactionQueuedMessage[] = [{ text: "main compaction", mode: "steer" }];
		const focused = createStubInteractiveModeContextForUiHelpers(fixture.session, {
			focusedAgentId: "Worker",
			compactionQueuedMessages,
		});
		new UiHelpers(focused.ctx).updatePendingMessagesDisplay();
		expect(focused.pendingMessagesContainer.children).toHaveLength(0);

		const main = createStubInteractiveModeContextForUiHelpers(fixture.session, { compactionQueuedMessages });
		new UiHelpers(main.ctx).updatePendingMessagesDisplay();
		expect(Bun.stripANSI(main.pendingMessagesContainer.render(120).join("\n"))).toContain("main compaction");
	});

	it("groups yield follow-ups under one heading", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		for (const text of ["inspect types", "run tests", "summarize"]) {
			session.agent.followUp({
				role: "user",
				content: text,
				attribution: "user",
				timestamp: Date.now(),
			});
		}

		const { ctx, pendingMessagesContainer } = createStubInteractiveModeContextForUiHelpers(session);
		new UiHelpers(ctx).updatePendingMessagesDisplay();

		const rendered = Bun.stripANSI(pendingMessagesContainer.render(120).join("\n"));
		expect(rendered).toContain("After yield · 3");
		expect(rendered).toContain("1. inspect types");
		expect(rendered).toContain("2. run tests");
		expect(rendered).toContain("3. summarize");
		expect(rendered).not.toContain("Follow-up:");
	});

	it("restores the compact slash form into the editor and clears the queue", async () => {
		fixture = await createRealSession();
		const { session } = fixture;
		queueCustomSteer(session, "/skill:test-skill arg1 arg2");

		const { ctx, editor } = createStubInteractiveModeContextForUiHelpers(session);
		const controller = new InputController(ctx);
		const count = controller.restoreQueuedMessagesToEditor();

		expect(count).toBe(1);
		expect(editor.getText()).toBe("/skill:test-skill arg1 arg2");
		expect(session.getQueuedMessages()).toEqual({ steering: [], followUp: [], liveSteered: 0 });
	});
});

function createEventControllerFixture(opts?: { optimisticSkillMessagePending?: boolean }) {
	const ctx = createInteractiveModeContext({
		optimisticSkillMessagePending: opts?.optimisticSkillMessagePending ?? false,
	});
	const updatePendingMessagesDisplay = vi.spyOn(ctx, "updatePendingMessagesDisplay");
	const addMessageToChat = vi.spyOn(ctx, "addMessageToChat");
	const reconcileOptimisticSkillMessage = vi.spyOn(ctx, "reconcileOptimisticSkillMessage");
	const controller = new EventController(ctx);
	return { controller, updatePendingMessagesDisplay, addMessageToChat, reconcileOptimisticSkillMessage };
}

describe("EventController custom queued-message refresh", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("refreshes the pending bar only for custom messages carrying __queueChipText", async () => {
		const { controller, updatePendingMessagesDisplay, addMessageToChat } = createEventControllerFixture();
		const queuedEvent: Extract<AgentSessionEvent, { type: "message_start" }> = {
			type: "message_start",
			message: {
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "first",
				display: true,
				details: {
					__queueChipText: "/skill:foo bar",
					name: "foo",
					path: "/s.md",
					args: "bar",
					lineCount: 1,
				} satisfies SkillPromptDetails,
				timestamp: Date.now(),
			},
		};
		await controller.handleEvent(queuedEvent);
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		expect(addMessageToChat).toHaveBeenCalledTimes(1);

		const unqueuedEvent: Extract<AgentSessionEvent, { type: "message_start" }> = {
			type: "message_start",
			message: {
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "second",
				display: true,
				details: undefined,
				timestamp: Date.now() + 1,
			},
		};
		await controller.handleEvent(unqueuedEvent);

		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		expect(addMessageToChat).toHaveBeenCalledTimes(2);
	});

	it("reconciles the optimistic skill row instead of duplicating it on the canonical message_start", async () => {
		const { controller, addMessageToChat, reconcileOptimisticSkillMessage } = createEventControllerFixture({
			optimisticSkillMessagePending: true,
		});
		const event: Extract<AgentSessionEvent, { type: "message_start" }> = {
			type: "message_start",
			message: {
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "skill body",
				display: true,
				attribution: "user",
				details: { name: "test-skill", path: "/s.md", lineCount: 1 } satisfies SkillPromptDetails,
				timestamp: Date.now(),
			},
		};
		await controller.handleEvent(event);

		expect(reconcileOptimisticSkillMessage).toHaveBeenCalledTimes(1);
		expect(reconcileOptimisticSkillMessage.mock.calls[0]?.[0]).toBe(event.message);
		expect(addMessageToChat).not.toHaveBeenCalled();
	});

	it("renders normally when no optimistic skill row is pending", async () => {
		const { controller, addMessageToChat, reconcileOptimisticSkillMessage } = createEventControllerFixture({
			optimisticSkillMessagePending: false,
		});
		const event: Extract<AgentSessionEvent, { type: "message_start" }> = {
			type: "message_start",
			message: {
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "skill body",
				display: true,
				attribution: "user",
				details: { name: "test-skill", path: "/s.md", lineCount: 1 } satisfies SkillPromptDetails,
				timestamp: Date.now(),
			},
		};
		await controller.handleEvent(event);

		expect(reconcileOptimisticSkillMessage).not.toHaveBeenCalled();
		expect(addMessageToChat).toHaveBeenCalledTimes(1);
	});
});
