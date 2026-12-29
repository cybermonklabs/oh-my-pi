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
import type { NavigateTreeResult } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { logger } from "@oh-my-pi/pi-utils";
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
			reportsLostBashResult: true,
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
			reportsLostBashResult: true,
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
			reportsLostBashResult: true,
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
			reportsLostBashResult: true,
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

/**
 * A queued Bash result `/tree`'s flush loses while Esc cancels the summarizing navigation is shown to the person:
 * the cancel stays a cancel, and the lost command and the append's error are shown with it, as the error alone is
 * when no Esc lands. The controller, the navigation, the Bash queue and the journal are real; only the store's failure
 * and the moment of Esc are injected.
 */
describe("SelectorController /tree with a Bash result its flush loses", () => {
	type Scenario = "the store refuses it again, with no Esc" | "the store refuses it again" | "its append fails";

	async function treeWithALostBashResult(scenario: Scenario) {
		const test = await createTestSession({ inMemory: true });
		const { session, sessionManager } = test;
		const command = "first Bash command";
		const later = "next Bash command";
		const refusal = scenario !== "its append fails";
		const escape = scenario !== "the store refuses it again, with no Esc";
		const error = refusal ? "Entry missing-entry not found" : "the append failed before writing";
		const attempts: string[] = [];
		const lostLogged: unknown[] = [];
		const harness = createHarness();
		const shown = { statuses: [] as string[], errors: [] as string[] };
		const seen = Promise.withResolvers<string>();
		try {
			sessionManager.appendMessage(userMsg("root"));
			const target = sessionManager.appendMessage(assistantMsg("selected"));
			const leaf = sessionManager.appendMessage(userMsg("the branch being left"));
			let streaming = true;
			Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
			for (const text of [command, later]) {
				session.recordBashResult(text, {
					output: text,
					exitCode: 0,
					cancelled: false,
					truncated: false,
					totalLines: 1,
					totalBytes: text.length,
					outputLines: 1,
					outputBytes: text.length,
				});
			}
			streaming = false;
			expect(session.hasPendingBashMessages, "UNKNOWN: no Bash result was queued").toBe(true);
			vi.spyOn(logger, "error").mockImplementation((_message, fields) => {
				lostLogged.push(fields);
			});
			vi.spyOn(logger, "warn").mockImplementation(() => {});
			const append = sessionManager.appendMessage.bind(sessionManager);
			vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
				if (message.role !== "bashExecution") return append(message);
				attempts.push(message.command);
				if (message.command !== command) return append(message);
				// A refusal is lost on its second try; any other failure on its first.
				if (escape && attempts.length === (refusal ? 2 : 1)) {
					const onEscape = harness.ctx.editor.onEscape;
					if (!onEscape) throw new Error("UNKNOWN: /tree never installed its Esc handler");
					onEscape();
				}
				if (refusal) return sessionManager.appendMessageToBranch(message, "missing-entry");
				throw new Error(error);
			});
			if (refusal) {
				// The first refusal keeps the result queued and reaches this caller as the error.
				await expect(session.navigateTree(target, { summarize: true })).rejects.toThrow(error);
				expect(session.hasPendingBashMessages, "UNKNOWN: the refused result was not kept").toBe(true);
				expect(lostLogged, "UNKNOWN: the first refusal was logged as a loss").toEqual([]);
			}
			const navigations: NavigateTreeResult[] = [];
			harness.navigateTree.mockImplementation(async (_entry, options) => {
				const result = await session.navigateTree(target, options);
				navigations.push(result);
				return result;
			});
			harness.ctx.session.abortBranchSummary = () => session.abortBranchSummary();
			harness.ctx.showStatus = message => {
				shown.statuses.push(message);
				seen.resolve(message);
			};
			harness.ctx.showError = message => {
				shown.errors.push(message);
				seen.resolve(message);
			};
			harness.controller.showTreeSelector();
			harness.selector().handleInput(SHIFT_ENTER);
			// The controller shows the loss and the cancellation in one step, so both are in by the time this resumes.
			const first = await seen.promise;
			expect(attempts, "UNKNOWN: the flush did not try the queued results").toEqual(
				refusal ? [command, command] : [command],
			);
			expect(lostLogged, "UNKNOWN: the flush did not lose the result").toContainEqual({ command, error });
			expect(sessionManager.getLeafId()).toBe(leaf);
			await session.flushToDisk();
			const saved = sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "bashExecution" ? [entry.message.command] : [],
				);
			expect(saved, "UNKNOWN: the lost result reached the journal").toEqual([later]);
			const context = session.agent.state.messages.flatMap(message =>
				message.role === "bashExecution" ? [message.command] : [],
			);
			expect(context, "UNKNOWN: the lost result reached the agent's context").toEqual([later]);
			return { first, shown, navigations, lost: { command, error } };
		} finally {
			vi.restoreAllMocks();
			await test.cleanup();
		}
	}

	it("control: with no Esc, a second refusal shows the append's error", async () => {
		const row = await treeWithALostBashResult("the store refuses it again, with no Esc");
		expect(row.shown.statuses).toEqual([]);
		expect(row.shown.errors).toEqual([expect.stringContaining("Entry missing-entry not found")]);
	});

	for (const scenario of ["the store refuses it again", "its append fails"] as const) {
		it(`shows the lost command and its error with the cancellation when Esc lands as ${scenario}`, async () => {
			const row = await treeWithALostBashResult(scenario);
			expect(row.navigations).toEqual([{ cancelled: true, aborted: true, lostBashResult: row.lost }]);
			// The loss is shown first, then the cancellation, which reopens the selector.
			expect(row.first).toContain(row.lost.command);
			expect(row.first).toContain(row.lost.error);
			expect(row.shown).toEqual({ statuses: ["Branch summarization cancelled"], errors: [row.first] });
		});
	}
});
