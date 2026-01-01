import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { setKittyProtocolActive } from "@oh-my-pi/pi-tui/keys";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

import { cfgBranchSummaryEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";

const SHIFT_ENTER = "\x1b[13;2u";

let settingsState: SettingsTestState | undefined;

beforeAll(() => {
	initTheme();
});

beforeEach(async () => {
	settingsState = beginSettingsTest();
	await Settings.init({ inMemory: true });
	setKittyProtocolActive(true);
});

afterEach(() => {
	setKittyProtocolActive(false);
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
});

function userNode(id: string, parentId: string | null, text: string): SessionTreeNode {
	const message: AgentMessage = { role: "user", content: text, timestamp: 1 };
	return {
		entry: {
			type: "message",
			id,
			parentId,
			timestamp: "2026-01-01T00:00:00Z",
			message,
		},
		children: [],
	};
}

type NavigateTree = (
	entryId: string,
	options: { summarize: boolean; customInstructions: string | undefined; allowAskReopen: boolean },
) => Promise<{ cancelled: boolean }>;
type ShowHookSelector = (title: string, options: string[]) => Promise<string | undefined>;

interface TreeSummaryHarness {
	ctx: InteractiveModeContext;
	controller: SelectorController;
	navigateTree: Mock<NavigateTree>;
	navigation: Promise<void>;
	selector(): { handleInput(key: string): void };
	showHookSelector: Mock<ShowHookSelector>;
}

function createHarness(summaryChoice = "No summary"): TreeSummaryHarness {
	const navigation = Promise.withResolvers<void>();
	const root = userNode("root", null, "Root prompt");
	const showHookSelector = vi.fn<ShowHookSelector>(async () => summaryChoice);
	const navigateTree = vi.fn<NavigateTree>(async () => {
		navigation.resolve();
		return { cancelled: false };
	});
	let selector: { handleInput(key: string): void } | undefined;
	const ctx = {
		sessionManager: {
			getTree: () => [root],
			getLeafId: () => null,
			appendLabelChange: vi.fn(),
			getSessionName: () => undefined,
		},
		ui: {
			terminal: { rows: 40 },
			setFocus: vi.fn(),
			requestRender: vi.fn(),
			requestComponentRender: vi.fn(),
		},
		editorContainer: {
			clear: vi.fn(),
			addChild: vi.fn(),
		},
		editor: {
			getText: () => "",
			setText: vi.fn(),
			setDraft: vi.fn(),
			onEscape: undefined,
		},
		showStatus: vi.fn(),
		showError: vi.fn(),
		showHookSelector,
		keybindings: { getKeys: () => ["escape"] },
		showHookEditor: vi.fn(),
		chatContainer: { addChild: vi.fn() },
		statusContainer: {
			addChild: vi.fn(),
			disposeChildren: vi.fn(),
		},
		renderInitialMessages: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		session: {
			navigateTree,
			abortBranchSummary: vi.fn(),
		},
	} as unknown as InteractiveModeContext;
	const controller = new SelectorController(ctx);
	controller.showSelector = create => {
		const result = create(() => {});
		selector = result.component as { handleInput(key: string): void };
	};
	return {
		ctx,
		controller,
		navigateTree,
		navigation: navigation.promise,
		selector: () => {
			if (!selector) throw new Error("Expected tree selector to be shown");
			return selector;
		},
		showHookSelector,
	};
}

describe("SelectorController tree branch summaries", () => {
	it("switches without a summary or prompt on plain enter by default", async () => {
		const harness = createHarness();

		harness.controller.showTreeSelector();
		harness.selector().handleInput("\r");
		await harness.navigation;

		expect(harness.showHookSelector).not.toHaveBeenCalled();
		expect(harness.navigateTree).toHaveBeenCalledWith("root", {
			summarize: false,
			customInstructions: undefined,
			allowAskReopen: true,
			origin: "outside",
		});
	});

	it("summarizes and switches on shift+enter without showing the prompt", async () => {
		const harness = createHarness();

		harness.controller.showTreeSelector();
		harness.selector().handleInput(SHIFT_ENTER);
		await harness.navigation;

		expect(harness.showHookSelector).not.toHaveBeenCalled();
		expect(harness.navigateTree).toHaveBeenCalledWith("root", {
			summarize: true,
			customInstructions: undefined,
			allowAskReopen: true,
			origin: "outside",
		});
	});

	it("skips the summary prompt on shift+enter even when branchSummary.enabled is on", async () => {
		cfgBranchSummaryEnabled.set(Settings.instance, true);
		const harness = createHarness();

		harness.controller.showTreeSelector();
		harness.selector().handleInput(SHIFT_ENTER);
		await harness.navigation;

		expect(harness.showHookSelector).not.toHaveBeenCalled();
		expect(harness.navigateTree).toHaveBeenCalledWith("root", {
			summarize: true,
			customInstructions: undefined,
			allowAskReopen: true,
			origin: "outside",
		});
	});

	it("still offers the summary prompt on plain enter when branchSummary.enabled is on", async () => {
		cfgBranchSummaryEnabled.set(Settings.instance, true);
		const harness = createHarness("Summarize");

		harness.controller.showTreeSelector();
		harness.selector().handleInput("\r");
		await harness.navigation;

		expect(harness.showHookSelector).toHaveBeenCalledWith("Summarize branch?", [
			"No summary",
			"Summarize",
			"Summarize with custom prompt",
		]);
		expect(harness.navigateTree).toHaveBeenCalledWith("root", {
			summarize: true,
			customInstructions: undefined,
			allowAskReopen: true,
			origin: "outside",
		});
	});
});

// Esc while `/tree` shows "Summarizing branch... (Esc to cancel)" cancels the navigation at each point before the
// summary: the status reads "Branch summarization cancelled", the leaf stays, and the tree selector opens again.
describe("SelectorController tree branch summary Esc", () => {
	for (const phase of ["history load", "before-tree hook"] as const) {
		it(`cancels /tree during the ${phase} and reopens the selector`, async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const finished = Promise.withResolvers<string>();
			const test = await createTestSession({
				inMemory: true,
				extensionRunner: {
					hasHandlers: (event: string) => event === "session_before_tree",
					emit: async () => {
						if (phase === "before-tree hook") {
							entered.resolve();
							await release.promise;
						}
						return { summary: { summary: "fixture summary" } };
					},
				} as unknown as ExtensionRunner,
			});
			try {
				const { sessionManager } = test;
				const target = sessionManager.appendMessage(userMsg("root"));
				sessionManager.appendMessage(assistantMsg("first answer"));
				sessionManager.appendMessage(userMsg("second"));
				const leaf = sessionManager.appendMessage(assistantMsg("second answer"));
				if (phase === "history load") {
					vi.spyOn(sessionManager, "isHistoryLoaded").mockReturnValueOnce(false);
					vi.spyOn(sessionManager, "loadHistory").mockImplementationOnce(async () => {
						entered.resolve();
						await release.promise;
					});
				}
				const harness = createHarness();
				harness.navigateTree.mockImplementation((_id, options) => test.session.navigateTree(target, options));
				harness.ctx.session.abortBranchSummary = () => test.session.abortBranchSummary();
				harness.ctx.showStatus = message => finished.resolve(message);
				harness.ctx.showError = message => finished.resolve(message);
				harness.controller.showTreeSelector();
				const originalSelector = harness.selector();
				originalSelector.handleInput(SHIFT_ENTER);
				const reached = await Promise.race([entered.promise.then(() => true), finished.promise.then(() => false)]);
				expect(reached, `UNKNOWN: the navigation ended before the ${phase}`).toBe(true);
				const onEscape = harness.ctx.editor.onEscape;
				expect(typeof onEscape).toBe("function");
				onEscape?.();
				release.resolve();
				expect(await finished.promise).toBe("Branch summarization cancelled");
				expect(sessionManager.getLeafId()).toBe(leaf);
				expect(harness.selector()).not.toBe(originalSelector);
			} finally {
				release.resolve();
				vi.restoreAllMocks();
				await test.cleanup();
			}
		});
	}
});
