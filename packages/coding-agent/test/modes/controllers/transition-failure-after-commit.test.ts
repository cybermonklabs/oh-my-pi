/**
 * A session transition that committed keeps the session where it took it, and a step after its commit that fails is
 * reported, not thrown. A TUI host that re-renders for the new state takes that failure through
 * `onFailureAfterCommit` and shows it after the re-render, which would clear a notice the session emitted meanwhile.
 * Each row drives one re-rendering caller with a step after the commit that fails, and asserts what the user is
 * shown, in order.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { TreeSelectorComponent } from "@oh-my-pi/pi-tui/overlays/tree-selector";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { createAssistantMessage } from "../../helpers/agent-session-setup";
import {
	createMode,
	entryOf,
	FIRST_ANSWER,
	FIRST_TURN,
	failBashSettleAtCommit,
	LATER_TURN,
	surfaceOf,
	TURN_AT,
	writeTarget,
} from "../../helpers/interactive-transition-mode";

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
			const seen = surfaceOf(mode, session, (message, options) => {
				if (options?.action) actions.push(options.action.run);
				if (message === "Rewind undone") undone.resolve();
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
