/**
 * The terminal's `/handoff` when a step fails after the handoff committed. The command passes the session its own
 * FailuresAfterCommit, since the transcript rebuild that follows a handoff clears a notice the session emitted, and
 * shows each message once, after that rebuild. A rebuild that fails after the commit is such a failure too, not a
 * failed handoff.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { ManualPass, SessionHandoffOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionHandoff } from "@oh-my-pi/pi-coding-agent/session/session-handoff";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { createMode } from "../../helpers/interactive-transition-mode";
import { outcomeOf } from "../../helpers/transition-journals";

const STEP_FAILURE = "STEP-AFTER-COMMIT-FAILURE";
const REPLAY_FAILURE = "REPLAY-FAILURE";

/** A terminal-owned record a mocked session hands out: `release` runs the terminal's walk once. */
function fakePass(): ManualPass {
	const pass = {
		id: 1,
		kind: "handoff",
		initiator: "terminal",
		releaseOwner: "terminal",
		signal: new AbortController().signal,
		phase: "reserved",
		settled: Promise.resolve("committed"),
		outcome: undefined,
		abandonIfUnclaimed: vi.fn(),
		release: vi.fn(async (walk: (context: unknown) => Promise<void>) => {
			await walk({ signal: new AbortController().signal, stage: vi.fn(), transferTo: vi.fn() });
		}),
	};
	return pass as unknown as ManualPass;
}

function createContainer() {
	return {
		children: [] as unknown[],
		addChild(child: unknown) {
			this.children.push(child);
		},
		clear() {
			this.children = [];
		},
		disposeChildren() {
			this.children = [];
		},
	};
}

/**
 * A terminal whose session's handoff commits, then records `stepFailure` as a step after the commit when given; the
 * transcript rebuild throws `replayFailure` when given. `events` holds the rebuild and each error shown, in order.
 */
function terminal(options: { stepFailure?: string; replayFailure?: string }) {
	const events: string[] = [];
	const statusContainer = createContainer();
	let loadingAnimation: { stop: () => void } | undefined;
	const ctx = {
		sessionManager: {
			isHistoryLoaded: () => true,
			getEntries: () => [{ type: "message" }, { type: "message" }],
		},
		session: {
			isStreaming: false,
			beginManualPass: vi.fn(() => fakePass()),
			handoff: vi.fn(async (_instructions: string | undefined, handoffOptions?: SessionHandoffOptions) => {
				if (options.stepFailure) {
					handoffOptions?.failuresAfterCommit?.add(
						failureAfterCommitMessage("Handed off the session", "handoff", new Error(options.stepFailure)),
					);
				}
				return { document: "## Goal\nContinue" };
			}),
		},
		get loadingAnimation() {
			return loadingAnimation;
		},
		set loadingAnimation(value: { stop: () => void } | undefined) {
			loadingAnimation = value;
		},
		statusContainer,
		keybindings: { getKeys: () => ["escape"] },
		ui: { requestRender: vi.fn(), requestComponentRender: vi.fn() },
		clearTransientSessionUi: vi.fn(() => {
			events.push("clear");
		}),
		renderInitialMessages: vi.fn(async () => {
			events.push("rebuild");
			if (options.replayFailure) throw new Error(options.replayFailure);
		}),
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		reloadTodos: vi.fn(async () => undefined),
		releaseCompactionQueue: vi.fn(async () => undefined),
		present: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn((message: string) => {
			events.push(`error: ${message}`);
		}),
	} as unknown as InteractiveModeContext;
	return { controller: new CommandController(ctx), events };
}

describe("/handoff with a step that fails after the commit", () => {
	beforeAll(async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("Expected dark theme");
		setThemeInstance(theme);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("shows the session's failure once, after the transcript rebuild", async () => {
		const { controller, events } = terminal({ stepFailure: STEP_FAILURE });

		await controller.handleHandoffCommand();

		expect(events).toEqual([
			"clear",
			"rebuild",
			`error: ${failureAfterCommitMessage("Handed off the session", "handoff", new Error(STEP_FAILURE))}`,
		]);
	});

	it("shows a rebuild that fails after the commit once, as a failure after the commit and not a failed handoff", async () => {
		const { controller, events } = terminal({ stepFailure: STEP_FAILURE, replayFailure: REPLAY_FAILURE });

		await controller.handleHandoffCommand();

		expect(events).toEqual([
			"clear",
			"rebuild",
			`error: ${failureAfterCommitMessage("Handed off the session", "handoff", new Error(STEP_FAILURE))}`,
			`error: ${failureAfterCommitMessage("Handed off the session", "handoff", new Error(REPLAY_FAILURE))}`,
		]);
	});

	it("control: a handoff whose steps all succeed shows no error", async () => {
		const { controller, events } = terminal({});

		await controller.handleHandoffCommand();

		expect(events).toEqual(["clear", "rebuild"]);
	});

	// The rows above mock the session, so they cannot see a session that both hands the command its failure and emits
	// it as a notice. Here the session and the transcript render are real: the failure is counted each time it is
	// shown, and in the chat the render leaves.
	it("a real session's handoff shows its failure after the commit once", async () => {
		const { mode, session, cleanup } = await createMode({
			extensions: true,
			// The newest turn is kept and the one before it is handed off.
			settings: {
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
			},
		});
		try {
			mode.ui.requestComponentRender = vi.fn();
			vi.spyOn(mode, "reloadTodos").mockResolvedValue(undefined);
			vi.spyOn(SessionHandoff.prototype, "generateDocument").mockImplementation(async () => ({
				document: "## Goal\nREAL-HANDOFF-DOCUMENT",
			}));
			// The first install of the handed-off conversation fails, after the compaction was appended.
			const leafBefore = session.sessionManager.getLeafId();
			const replace = session.replaceMessagesFromSessionContext.bind(session);
			let failed = false;
			vi.spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(messages => {
				if (!failed && session.sessionManager.getLeafId() !== leafBefore) {
					failed = true;
					throw new Error(STEP_FAILURE);
				}
				replace(messages);
			});
			const shownErrors = vi.spyOn(mode, "showError");

			const outcome = await outcomeOf(executeBuiltinSlashCommand("/handoff", { ctx: mode }));
			// A notice the session emitted mounts through the event controller's queue: let it run first.
			await mode.eventController.runSerialized(async () => {});

			const failure = failureAfterCommitMessage("Handed off the session", "handoff", new Error(STEP_FAILURE));
			const chat = stripVTControlCharacters(mode.chatContainer.render(240).join("\n"));
			expect({
				outcome,
				failed,
				handedOff: JSON.stringify(session.messages).includes("REAL-HANDOFF-DOCUMENT"),
				copies: chat.split(failure).length - 1,
				shown: shownErrors.mock.calls.filter(([message]) => message === failure).length,
			}).toEqual({ outcome: "ran: true", failed: true, handedOff: true, copies: 1, shown: 1 });
		} finally {
			await cleanup();
		}
	});
});
