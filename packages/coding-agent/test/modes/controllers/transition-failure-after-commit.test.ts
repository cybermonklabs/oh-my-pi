/**
 * A session transition that committed keeps the session where it took it, and a step after its commit that fails is
 * reported, not thrown. A TUI host that re-renders for the new state takes that failure in a `FailuresAfterCommit`
 * and shows it after the re-render, which would clear a notice the session emitted meanwhile.
 * Each row drives one re-rendering caller with a step after the commit that fails, and asserts what the user is
 * shown, in order.
 */
import { afterEach, beforeAll, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { type Component, Text } from "@oh-my-pi/pi-tui";
import { TreeSelectorComponent } from "@oh-my-pi/pi-tui/overlays/tree-selector";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme";
import { createAssistantMessage } from "../../helpers/agent-session-setup";
import {
	createMode,
	entryOf,
	FIRST_ANSWER,
	FIRST_TURN,
	failBashSettleAtCommit,
	failNextStep,
	LATER_TURN,
	surfaceOf,
	TURN_AT,
	writeTarget,
} from "../../helpers/interactive-transition-mode";
import { outcomeOf } from "../../helpers/transition-journals";

beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** The error line that reports a transition which committed as `moved` and then failed a step after its commit. */
function failedAfter(moved: string, transition: string): string {
	return `error: ${moved}, but finishing the ${transition} failed: injected failure after the commit`;
}

const NAVIGATION_FAILED = failedAfter("Moved to another point of the session tree", "navigation");

function newSessionFailed(session: AgentSession): string {
	return failedAfter(`Started new session ${session.sessionManager.getSessionId()}`, "new session");
}

describe("an extension command's transition whose step after its commit fails", () => {
	it.each([
		["initial", "switchSession"],
		["initial", "reload"],
		["initial", "newSession"],
		["initial", "branch"],
		["initial", "navigateTree"],
		["reinitialized", "switchSession"],
		["reinitialized", "reload"],
		["reinitialized", "newSession"],
		["reinitialized", "branch"],
		["reinitialized", "navigateTree"],
	] as const)("%s context: %s re-renders the session it runs and then shows the failure", async (binding, action) => {
		const { mode, session, extensionRunner, cleanup } = await createMode({ extensions: true });
		try {
			if (!extensionRunner) throw new Error("Expected an extension runner");
			mode.ui.requestComponentRender = vi.fn();
			const controller = new ExtensionUiController(mode);
			await controller.initHooksAndCustomTools();
			if (binding === "reinitialized") controller.initializeHookRunner(extensionRunner.getUIContext(), true);
			const context = extensionRunner.createCommandContext();
			// Its own id per row: a session of an earlier row, never disposed, still claims the id it switched to.
			const targetId = `${binding}-extension-target`;
			const target = await writeTarget(session, targetId);
			const before = session.sessionFile;
			const laterTurn = entryOf(session, LATER_TURN);
			const firstAnswer = entryOf(session, FIRST_ANSWER);
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			const run = {
				switchSession: () => context.switchSession(target),
				reload: () => context.reload(),
				newSession: () => context.newSession(),
				branch: () => context.branch(laterTurn),
				navigateTree: () => context.navigateTree(firstAnswer),
			}[action];
			const result = await run();

			const file = session.sessionFile;
			const id = session.sessionManager.getSessionId();
			const shown = {
				switchSession: [`render: ${target}`, failedAfter(`Switched to session ${targetId}`, "switch")],
				reload: [`render: ${before}`, "status: Reloaded session", failedAfter("Reloaded the session", "reload")],
				newSession: [`reset transcript: ${file}`, "present", newSessionFailed(session)],
				branch: [
					`render: ${file}`,
					"status: Branched to new session",
					failedAfter(`Branched into session ${id}`, "branch"),
				],
				navigateTree: [`render: ${before}`, "status: Navigated to selected point", NAVIGATION_FAILED],
			}[action];
			expect({ result, moved: file !== before, onTarget: file === target, seen }).toEqual({
				result: action === "reload" ? undefined : { cancelled: false },
				moved: action !== "reload" && action !== "navigateTree",
				onTarget: action === "switchSession",
				seen: shown,
			});
		} finally {
			await cleanup();
		}
	});
});

describe("a TUI transition whose step after its commit fails re-renders and then shows the failure", () => {
	// One display path, shared by both commands (and by the internal resets of plan approval and loop mode).
	it.each(["/new", "/delete"] as const)("%s resets the transcript for the new session", async command => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			expect(await executeBuiltinSlashCommand(command, { ctx: mode })).toBe(true);

			const file = session.sessionFile;
			expect({ moved: file !== before, seen }).toEqual({
				moved: true,
				seen: [`reset transcript: ${file}`, "present", newSessionFailed(session)],
			});
		} finally {
			await cleanup();
		}
	});

	it("/clear resets the transcript of the cleared context", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			// A reset settles no Bash transition: its memory reset is the step after its commit that fails.
			spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(() => {
				throw new Error("injected failure after the commit");
			});
			const seen = surfaceOf(mode, session);

			expect(await executeBuiltinSlashCommand("/clear", { ctx: mode })).toBe(true);

			expect({ sessionFile: session.sessionFile, seen }).toEqual({
				sessionFile: before,
				seen: [`reset transcript: ${before}`, "present", failedAfter("Cleared the context", "reset")],
			});
		} finally {
			await cleanup();
		}
	});

	// A whole-session fork keeps the conversation on screen: the fork's notice is what it adds, and the failure
	// follows it.
	it("/fork notes the fork", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			expect(await executeBuiltinSlashCommand("/fork", { ctx: mode })).toBe(true);

			expect({ moved: session.sessionFile !== before, seen }).toEqual({
				moved: true,
				seen: ["present", failedAfter(`Forked into session ${session.sessionManager.getSessionId()}`, "fork")],
			});
		} finally {
			await cleanup();
		}
	});

	// One display path, shared with the session selector's delete of the session it runs.
	it("/session delete renders the new session it detached onto, before the selector opens", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			if (!before) throw new Error("Expected a journal on disk");
			vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			expect(await executeBuiltinSlashCommand("/session delete", { ctx: mode })).toBe(true);

			const file = session.sessionFile;
			expect({ moved: file !== before, deleted: !fs.existsSync(before), seen }).toEqual({
				moved: true,
				deleted: true,
				seen: [`render: ${file}`, newSessionFailed(session), "status: Session deleted"],
			});
		} finally {
			await cleanup();
		}
	});

	it("a transcript turn's fork renders the copy", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			const previous = session.sessionManager.getSessionId();
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			await new SelectorController(mode).runTurnAction("fork", { role: "user", at: TURN_AT[FIRST_TURN] });

			const file = session.sessionFile;
			expect({ moved: file !== before, seen }).toEqual({
				moved: true,
				seen: [
					`render: ${file}`,
					`status: Forked into a new session · /resume ${previous} returns`,
					failedAfter(`Forked into session ${session.sessionManager.getSessionId()}`, "fork"),
				],
			});
		} finally {
			await cleanup();
		}
	});

	// One display path, shared with Esc Esc's rewind selector.
	it("a transcript turn's edit rewinds and renders the branch it rewound to", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			await new SelectorController(mode).runTurnAction("edit", { role: "user", at: TURN_AT[LATER_TURN] });

			expect({ sessionFile: session.sessionFile, draft: mode.editor.getText(), seen }).toEqual({
				sessionFile: before,
				draft: LATER_TURN,
				seen: [`render: ${before}`, "status: Rewound 1 turn", NAVIGATION_FAILED],
			});
		} finally {
			await cleanup();
		}
	});

	it("a transcript turn's retry rewinds, renders and sends the turn again", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			vi.spyOn(mode.editor, "submit").mockImplementation(() => {
				seen.push(`submit: ${mode.editor.getText()}`);
			});

			await new SelectorController(mode).runTurnAction("retry", { role: "user", at: TURN_AT[LATER_TURN] });

			expect({ sessionFile: session.sessionFile, seen }).toEqual({
				sessionFile: before,
				seen: [`render: ${before}`, `submit: ${LATER_TURN}`, "status: Retrying the turn", NAVIGATION_FAILED],
			});
		} finally {
			await cleanup();
		}
	});

	it("a rewind's Undo renders the branch it went back to", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const leafBefore = session.sessionManager.getLeafId();
			const actions: (() => void)[] = [];
			const undone = Promise.withResolvers<void>();
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session, (line, options) => {
				if (options?.action) actions.push(options.action.run);
				if (line === "status: Rewind undone") undone.resolve();
			});
			await new SelectorController(mode).runTurnAction("edit", { role: "user", at: TURN_AT[LATER_TURN] });
			const undo = actions[0];
			if (!undo) throw new Error("Expected the rewind's Undo");

			undo();
			// The Undo runs without a promise to wait on; the status it shows last before the failure marks its end.
			await undone.promise;

			const file = session.sessionFile;
			expect({ leaf: session.sessionManager.getLeafId(), seen }).toEqual({
				leaf: leafBefore,
				seen: [
					`render: ${file}`,
					"status: Rewound 1 turn",
					NAVIGATION_FAILED,
					`render: ${file}`,
					"status: Rewind undone",
					NAVIGATION_FAILED,
				],
			});
		} finally {
			await cleanup();
		}
	});

	// One display path, shared with the re-answer of a past `ask`, which navigates a second time.
	it("/tree renders the point picked", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			const firstAnswer = entryOf(session, FIRST_ANSWER);
			const selector = new SelectorController(mode);
			let picker: unknown;
			selector.showSelector = create => {
				picker = create(() => {}).component;
			};
			vi.spyOn(mode, "showHookSelector").mockResolvedValue("No summary");
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			selector.showTreeSelector();
			if (!(picker instanceof TreeSelectorComponent)) throw new Error("Expected the session tree");
			const pick = picker.getTreeList().onSelect;
			if (!pick) throw new Error("Expected the tree's pick handler");

			// The handler the controller gives the tree is async: the promise it returns is the whole pick.
			await Promise.resolve(pick(firstAnswer, { summarize: false }));

			expect({ sessionFile: session.sessionFile, leaf: session.sessionManager.getLeafId(), seen }).toEqual({
				sessionFile: before,
				leaf: firstAnswer,
				seen: [`render: ${before}`, "status: Navigated to selected point", NAVIGATION_FAILED],
			});
		} finally {
			await cleanup();
		}
	});

	it("a /btw answer's branch renders the copy", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			const leafId = session.sessionManager.getLeafId();
			if (!leafId) throw new Error("Expected a leaf");
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			await mode.handleBtwBranch(
				"Btw question",
				createAssistantMessage("Btw answer"),
				leafId,
				session.sessionManager.getSessionId(),
			);

			const file = session.sessionFile;
			if (!file) throw new Error("Expected the copy's journal");
			expect({ moved: file !== before, seen }).toEqual({
				moved: true,
				seen: [
					`render: ${file}`,
					`status: Branched /btw to ${path.basename(file)}`,
					failedAfter(`Branched the /btw answer into session ${session.sessionManager.getSessionId()}`, "branch"),
				],
			});
		} finally {
			await cleanup();
		}
	});
});

/** What a todo reload that cannot read its list rejects with, in the rows below. */
const TODOS_FAILED = "todos failure";

/** An extension command context: the one `initHooksAndCustomTools` binds, or the one a reinitialize binds after it. */
async function extensionContext(
	mode: InteractiveMode,
	extensionRunner: ExtensionRunner | undefined,
	binding: "initial" | "reinitialized",
): Promise<ExtensionCommandContext> {
	if (!extensionRunner) throw new Error("Expected an extension runner");
	mode.ui.requestComponentRender = vi.fn();
	const controller = new ExtensionUiController(mode);
	await controller.initHooksAndCustomTools();
	if (binding === "reinitialized") controller.initializeHookRunner(extensionRunner.getUIContext(), true);
	return extensionRunner.createCommandContext();
}

/** The text `content`, mounted by `present`, shows, without its styling. */
function presentedText(content: Component | readonly Component[]): string {
	return (Array.isArray(content) ? content : [content])
		.filter((component): component is Text => component instanceof Text)
		.map(component => stripVTControlCharacters(component.getText()))
		.join(" ");
}

// A transition that committed with a failed step is followed by the caller's own work: a re-render, a todo reload, a
// mount. That work can throw too. The failure of the transition is shown once all the same, after what the work did
// show, and the work's own failure goes where it goes today.
describe("a TUI transition whose work after its commit throws shows the failure after its commit once", () => {
	it.each(["/new", "/delete"] as const)("%s whose todo reload rejects", async command => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "reloadTodos", TODOS_FAILED);

			const outcome = await outcomeOf(executeBuiltinSlashCommand(command, { ctx: mode }));

			expect({ outcome, seen }).toEqual({
				outcome: `failed: ${TODOS_FAILED}`,
				seen: [`reset transcript: ${session.sessionFile}`, "present", newSessionFailed(session)],
			});
		} finally {
			await cleanup();
		}
	});

	it("/clear whose mount of its notice throws", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(() => {
				throw new Error("injected failure after the commit");
			});
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "present", "mount failure");

			const outcome = await outcomeOf(executeBuiltinSlashCommand("/clear", { ctx: mode }));

			expect({ outcome, seen }).toEqual({
				outcome: "failed: mount failure",
				seen: [`reset transcript: ${before}`, "present", failedAfter("Cleared the context", "reset")],
			});
		} finally {
			await cleanup();
		}
	});

	it("/fork whose mount of its notice throws", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "present", "mount failure");

			const outcome = await outcomeOf(executeBuiltinSlashCommand("/fork", { ctx: mode }));

			expect({ outcome, seen }).toEqual({
				outcome: "failed: mount failure",
				seen: ["present", failedAfter(`Forked into session ${session.sessionManager.getSessionId()}`, "fork")],
			});
		} finally {
			await cleanup();
		}
	});

	// `/resume <id>` shows a rejection of the resume itself, after the failure the resume showed.
	it("/resume whose todo reload rejects", async () => {
		const { mode, session, cleanup } = await createMode();
		try {
			const target = await writeTarget(session, "todos-resume-target");
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "reloadTodos", TODOS_FAILED);

			const outcome = await outcomeOf(executeBuiltinSlashCommand("/resume todos-resume-target", { ctx: mode }));

			expect({ outcome, sessionFile: session.sessionFile, seen }).toEqual({
				outcome: "ran: true",
				sessionFile: target,
				seen: [
					`render: ${target}`,
					failedAfter("Switched to session todos-resume-target", "switch"),
					`error: ${TODOS_FAILED}`,
				],
			});
		} finally {
			await cleanup();
		}
	});

	it("a transcript turn's fork whose todo reload rejects", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "reloadTodos", TODOS_FAILED);

			const outcome = await outcomeOf(
				new SelectorController(mode).runTurnAction("fork", { role: "user", at: TURN_AT[FIRST_TURN] }),
			);

			expect({ outcome, seen }).toEqual({
				outcome: `failed: ${TODOS_FAILED}`,
				seen: [
					`render: ${session.sessionFile}`,
					failedAfter(`Forked into session ${session.sessionManager.getSessionId()}`, "fork"),
				],
			});
		} finally {
			await cleanup();
		}
	});

	// The rewind shows a rejection of its own work itself, before the failure after its commit.
	it.each(["edit", "retry"] as const)("a transcript turn's %s whose todo reload rejects", async turn => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "reloadTodos", TODOS_FAILED);

			const outcome = await outcomeOf(
				new SelectorController(mode).runTurnAction(turn, { role: "user", at: TURN_AT[LATER_TURN] }),
			);

			expect({ outcome, seen }).toEqual({
				outcome: "ran: undefined",
				seen: [`render: ${before}`, `error: ${TODOS_FAILED}`, NAVIGATION_FAILED],
			});
		} finally {
			await cleanup();
		}
	});

	it("a rewind's Undo whose todo reload rejects", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const actions: (() => void)[] = [];
			const todosShown = Promise.withResolvers<void>();
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session, (line, options) => {
				if (options?.action) actions.push(options.action.run);
				if (line === `error: ${TODOS_FAILED}`) todosShown.resolve();
			});
			await new SelectorController(mode).runTurnAction("edit", { role: "user", at: TURN_AT[LATER_TURN] });
			const undo = actions[0];
			if (!undo) throw new Error("Expected the rewind's Undo");
			failNextStep(mode, "reloadTodos", TODOS_FAILED);

			undo();
			// The Undo runs without a promise to wait on. It shows the todo failure from its catch, and what it shows
			// after that runs at once, before this row goes on.
			await todosShown.promise;

			const file = session.sessionFile;
			expect(seen).toEqual([
				`render: ${file}`,
				"status: Rewound 1 turn",
				NAVIGATION_FAILED,
				`render: ${file}`,
				`error: ${TODOS_FAILED}`,
				NAVIGATION_FAILED,
			]);
		} finally {
			await cleanup();
		}
	});

	it("/tree whose todo reload rejects", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			const firstAnswer = entryOf(session, FIRST_ANSWER);
			const selector = new SelectorController(mode);
			let picker: unknown;
			selector.showSelector = create => {
				picker = create(() => {}).component;
			};
			vi.spyOn(mode, "showHookSelector").mockResolvedValue("No summary");
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "reloadTodos", TODOS_FAILED);
			selector.showTreeSelector();
			if (!(picker instanceof TreeSelectorComponent)) throw new Error("Expected the session tree");
			const pick = picker.getTreeList().onSelect;
			if (!pick) throw new Error("Expected the tree's pick handler");

			await Promise.resolve(pick(firstAnswer, { summarize: false }));

			expect({ leaf: session.sessionManager.getLeafId(), seen }).toEqual({
				leaf: firstAnswer,
				seen: [`render: ${before}`, `error: ${TODOS_FAILED}`, NAVIGATION_FAILED],
			});
		} finally {
			await cleanup();
		}
	});

	it("/session delete whose todo reload rejects after it detached", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "reloadTodos", TODOS_FAILED);

			const outcome = await outcomeOf(executeBuiltinSlashCommand("/session delete", { ctx: mode }));

			expect({ outcome, seen }).toEqual({
				outcome: `failed: ${TODOS_FAILED}`,
				seen: [`render: ${session.sessionFile}`, newSessionFailed(session)],
			});
		} finally {
			await cleanup();
		}
	});

	it.each([
		["initial", "switchSession"],
		["initial", "reload"],
		["initial", "newSession"],
		["initial", "branch"],
		["initial", "navigateTree"],
		["reinitialized", "switchSession"],
		["reinitialized", "reload"],
		["reinitialized", "newSession"],
		["reinitialized", "branch"],
		["reinitialized", "navigateTree"],
	] as const)("%s extension context: %s whose todo reload rejects", async (binding, action) => {
		const { mode, session, extensionRunner, cleanup } = await createMode({ extensions: true });
		try {
			const context = await extensionContext(mode, extensionRunner, binding);
			const targetId = `${binding}-todos-extension-target`;
			const target = await writeTarget(session, targetId);
			const before = session.sessionFile;
			const laterTurn = entryOf(session, LATER_TURN);
			const firstAnswer = entryOf(session, FIRST_ANSWER);
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "reloadTodos", TODOS_FAILED);

			const run = {
				switchSession: () => context.switchSession(target),
				reload: () => context.reload(),
				newSession: () => context.newSession(),
				branch: () => context.branch(laterTurn),
				navigateTree: () => context.navigateTree(firstAnswer),
			}[action];
			const outcome = await outcomeOf(run());

			const file = session.sessionFile;
			const id = session.sessionManager.getSessionId();
			const shown = {
				switchSession: [`render: ${target}`, failedAfter(`Switched to session ${targetId}`, "switch")],
				reload: [`render: ${before}`, failedAfter("Reloaded the session", "reload")],
				newSession: [`reset transcript: ${file}`, "present", newSessionFailed(session)],
				branch: [`render: ${file}`, failedAfter(`Branched into session ${id}`, "branch")],
				navigateTree: [`render: ${before}`, NAVIGATION_FAILED],
			}[action];
			expect({ outcome, seen }).toEqual({ outcome: `failed: ${TODOS_FAILED}`, seen: shown });
		} finally {
			await cleanup();
		}
	});

	// The branch committed before the re-render threw: that throw is one more failure after the commit, shown with the
	// session's own in the same display, never as a branch that could not be made.
	it("a /btw answer's branch whose re-render rejects", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			const leafId = session.sessionManager.getLeafId();
			if (!leafId) throw new Error("Expected a leaf");
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);
			failNextStep(mode, "renderInitialMessages", "render failure");

			const outcome = await outcomeOf(
				mode.handleBtwBranch(
					"Btw question",
					createAssistantMessage("Btw answer"),
					leafId,
					session.sessionManager.getSessionId(),
				),
			);

			const moved = `Branched the /btw answer into session ${session.sessionManager.getSessionId()}`;
			expect({ outcome, moved: session.sessionFile !== before, seen }).toEqual({
				outcome: "ran: undefined",
				moved: true,
				seen: [
					`render: ${session.sessionFile}`,
					failedAfter(moved, "branch"),
					`error: ${moved}, but finishing the branch failed: render failure`,
				],
			});
		} finally {
			await cleanup();
		}
	});

	// The control: a branch that rejected did not commit, and only that says the branch could not be made.
	it("a /btw answer's branch that rejects says it cannot branch", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			const leafId = session.sessionManager.getLeafId();
			if (!leafId) throw new Error("Expected a leaf");
			vi.spyOn(session, "branchFromBtw").mockRejectedValue(new Error("injected branch failure"));
			const seen = surfaceOf(mode, session);

			const outcome = await outcomeOf(
				mode.handleBtwBranch(
					"Btw question",
					createAssistantMessage("Btw answer"),
					leafId,
					session.sessionManager.getSessionId(),
				),
			);

			expect({ outcome, sessionFile: session.sessionFile, seen }).toEqual({
				outcome: "ran: undefined",
				sessionFile: before,
				seen: ["error: Cannot branch /btw: injected branch failure"],
			});
		} finally {
			await cleanup();
		}
	});
});

// An extension's setup of the session its `newSession` started runs after that session committed: one that throws
// is a failure after the commit like the session's own, and the call still resolves as moved.
describe("an extension command's newSession whose setup throws", () => {
	it.each(["initial", "reinitialized"] as const)(
		"%s context: resolves, and shows the session's failure and the setup's after the transcript reset",
		async binding => {
			const { mode, session, extensionRunner, cleanup } = await createMode({ extensions: true });
			try {
				const context = await extensionContext(mode, extensionRunner, binding);
				failBashSettleAtCommit();
				const seen = surfaceOf(mode, session);
				let setUp: unknown;

				const outcome = await outcomeOf(
					context.newSession({
						setup: async sessionManager => {
							setUp = sessionManager;
							throw new Error("setup failure");
						},
					}),
				);

				const id = session.sessionManager.getSessionId();
				expect({ outcome, setUpOnSession: setUp === session.sessionManager, seen }).toEqual({
					outcome: `ran: ${JSON.stringify({ cancelled: false })}`,
					setUpOnSession: true,
					seen: [
						`reset transcript: ${session.sessionFile}`,
						"present",
						newSessionFailed(session),
						`error: Started new session ${id}, but finishing the new session failed: setup failure`,
					],
				});
			} finally {
				await cleanup();
			}
		},
	);
});

describe("/delete says the session was deleted only when its journal is gone", () => {
	// The session's own delete runs after the new journal committed; a delete that fails there is reported into the
	// caller's FailuresAfterCommit and leaves the old journal on disk. Stubbed here at the session's boundary.
	it("a delete that failed after the commit keeps the plain notice and shows the failure once", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			if (!before) throw new Error("Expected a journal on disk");
			const failure = failureAfterCommitMessage(
				`Started new session ${session.sessionManager.getSessionId()}`,
				"new session",
				new Error("injected delete failure"),
			);
			vi.spyOn(session, "newSession").mockImplementation(async options => {
				options?.failuresAfterCommit?.add(failure);
				return true;
			});
			const seen = surfaceOf(mode, session);
			(mode.present as Mock<InteractiveMode["present"]>).mockImplementation(content => {
				seen.push(`present: ${presentedText(content)}`);
			});

			expect(await executeBuiltinSlashCommand("/delete", { ctx: mode })).toBe(true);

			expect({ kept: fs.existsSync(before), seen }).toEqual({
				kept: true,
				seen: [
					`reset transcript: ${before}`,
					`present: ${theme.status.success} New session started`,
					`error: ${failure}`,
				],
			});
		} finally {
			await cleanup();
		}
	});

	// The control: the notice can say "deleted", and does when the journal is gone.
	it("a delete that removed the journal says so", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		try {
			const before = session.sessionFile;
			if (!before) throw new Error("Expected a journal on disk");
			const seen = surfaceOf(mode, session);
			(mode.present as Mock<InteractiveMode["present"]>).mockImplementation(content => {
				seen.push(`present: ${presentedText(content)}`);
			});

			expect(await executeBuiltinSlashCommand("/delete", { ctx: mode })).toBe(true);

			expect({ kept: fs.existsSync(before), seen }).toEqual({
				kept: false,
				seen: [`reset transcript: ${session.sessionFile}`, `present: ${theme.status.success} Session deleted`],
			});
		} finally {
			await cleanup();
		}
	});
});

// A move that resolves moved the session, and one that rejects did not. Stubbed at the session's boundary: the move
// itself is the session's.
describe("/move", () => {
	async function moveMode() {
		const created = await createMode({ extensions: true });
		const destination = path.join(created.session.sessionManager.getCwd(), "moved-here");
		fs.mkdirSync(destination);
		const seen = surfaceOf(created.mode, created.session);
		vi.spyOn(created.mode, "applyCwdChange").mockImplementation(async cwd => {
			seen.push(`cwd: ${cwd}`);
			return true;
		});
		return { ...created, destination, seen };
	}

	it("applies the cwd of a move that resolved, then shows its failure after its commit once", async () => {
		const { mode, session, destination, seen, cleanup } = await moveMode();
		try {
			const failure = failureAfterCommitMessage(
				`Moved the session to ${destination}`,
				"move",
				new Error("injected failure after the commit"),
			);
			const move = vi.spyOn(session, "moveSession").mockImplementation(async (_cwd, _dir, options) => {
				options?.failuresAfterCommit?.add(failure);
			});

			await mode.handleMoveCommand(destination);

			expect({ moves: move.mock.calls.length, seen }).toEqual({
				moves: 1,
				seen: [`cwd: ${destination}`, `error: ${failure}`, "present"],
			});
		} finally {
			await cleanup();
		}
	});

	it("keeps the cwd of a move that rejected and says the move failed", async () => {
		const { mode, session, destination, seen, cleanup } = await moveMode();
		try {
			vi.spyOn(session, "moveSession").mockRejectedValue(new Error("injected move failure"));

			await mode.handleMoveCommand(destination);

			expect(seen).toEqual(["error: Move failed: injected move failure"]);
		} finally {
			await cleanup();
		}
	});
});

// The rows above stub the transcript render. Here it is the real one, which rebuilds the chat: a failure shown
// before it finished would be cleared, and one shown twice after it would be there twice. A notice the session emits
// during the switch lands before the rebuild, which clears it, so the rows also count each time the failure is shown.
describe("/resume with the real transcript renderer", () => {
	it.each([
		["normal-render", false],
		["todos-fail-render", true],
	] as const)("%s: the rendered chat shows the failure after the switch's commit once", async (id, todosFail) => {
		const { mode, session, cleanup } = await createMode();
		try {
			mode.ui.requestComponentRender = vi.fn();
			const target = await writeTarget(session, id);
			failBashSettleAtCommit();
			const reload = vi.spyOn(mode, "reloadTodos");
			const shownErrors = vi.spyOn(mode, "showError");
			if (todosFail) reload.mockRejectedValueOnce(new Error(TODOS_FAILED));
			else reload.mockResolvedValue(undefined);

			const outcome = await outcomeOf(executeBuiltinSlashCommand(`/resume ${id}`, { ctx: mode }));
			// A notice the session emitted mounts through the event controller's queue: let it run first.
			await mode.eventController.runSerialized(async () => {});

			const failure = "injected failure after the commit";
			const chat = stripVTControlCharacters(mode.chatContainer.render(240).join("\n"));
			expect({
				outcome,
				onTarget: session.sessionFile === target,
				copies: chat.split(failure).length - 1,
				shown: shownErrors.mock.calls.filter(([message]) => message.includes(failure)).length,
				todosShown: chat.includes(TODOS_FAILED),
			}).toEqual({ outcome: "ran: true", onTarget: true, copies: 1, shown: 1, todosShown: todosFail });
		} finally {
			await cleanup();
		}
	});
});
