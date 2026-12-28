/**
 * The terminal's `/handoff` when a step fails after the handoff committed. The command passes the session its own
 * FailuresAfterCommit, since the transcript rebuild that follows a handoff clears a notice the session emitted, and
 * shows each message once, after that rebuild. A rebuild that fails after the commit is such a failure too, not a
 * failed handoff.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { ManualPass, SessionHandoffOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";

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
});
