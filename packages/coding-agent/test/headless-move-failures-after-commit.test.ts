/**
 * Headless `/move` (the command ACP, RPC and print mode run) and a session move that committed. `moveSession` resolves
 * once the session is at the destination, also when a step after that commit failed, and then the process follows the
 * session there; it rejects when the session did not move. The command passes a FailuresAfterCommit, so it, not a
 * session notice that a headless client may never show, reports each such failure: once, through its output.
 *
 * `moveSession` is stubbed to the contract the command codes against; how a session moves is not under test here.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionTransitionReporting } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import {
	failureAfterCommitMessage,
	FailuresAfterCommit,
} from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { getProjectDir, setProjectDir } from "@oh-my-pi/pi-utils";

const MOVE_STEP_FAILURE = "MOVE-STEP-FAILURE";

/**
 * A headless runtime whose session moves as `move` says. Without a FailuresAfterCommit the stub emits the failure as
 * the session does, as a notice (`notices`), so a command that passes none shows nothing in `output`.
 */
function headlessRuntime(sourceCwd: string, move: "committed with a failure" | Error) {
	const output: string[] = [];
	const notices: string[] = [];
	const manager = {
		cwd: sourceCwd,
		getCwd() {
			return this.cwd;
		},
		isHistoryLoaded: () => true,
		// The rescope after a move admits the history it reads (the switch follow-up); this stub holds none.
		admitHistory: async () => {},
		captureState() {
			return { cwd: this.cwd };
		},
		async rollbackMove(state: { cwd: string }) {
			this.cwd = state.cwd;
		},
	};
	const settings = Settings.isolated();
	const session = {
		isStreaming: false,
		settings,
		effectiveExtensionRoots: undefined,
		setTitleSystemPrompt: () => {},
		setSlashCommands: () => {},
		async moveSession(newCwd: string, _targetSessionDir?: string, options?: SessionTransitionReporting) {
			if (move instanceof Error) throw move;
			manager.cwd = newCwd;
			const message = failureAfterCommitMessage(
				`Moved the session to ${newCwd}`,
				"move",
				new Error(MOVE_STEP_FAILURE),
			);
			if (options?.failuresAfterCommit) FailuresAfterCommit.record(options.failuresAfterCommit, message);
			else notices.push(message);
		},
	};
	const runtime: SlashCommandRuntime = {
		session: session as unknown as AgentSession,
		sessionManager: manager as unknown as SessionManager,
		settings,
		cwd: sourceCwd,
		output: text => {
			output.push(text);
		},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	};
	return { runtime, manager, output, notices };
}

describe("headless /move after the session move committed", () => {
	let root: string;
	let source: string;
	let target: string;
	let projectDirBefore: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-headless-move-commit-"));
		source = path.join(root, "source");
		target = path.join(root, "target");
		await fs.mkdir(source);
		await fs.mkdir(target);
		projectDirBefore = getProjectDir();
	});

	afterEach(async () => {
		setProjectDir(projectDirBefore);
		await fs.rm(root, { recursive: true, force: true });
	});

	it("follows a move that resolved with a failed step, and outputs that failure once", async () => {
		const { runtime, manager, output, notices } = headlessRuntime(source, "committed with a failure");

		const result = await executeAcpBuiltinSlashCommand(`/move ${target}`, runtime);

		const failure = failureAfterCommitMessage(`Moved the session to ${target}`, "move", new Error(MOVE_STEP_FAILURE));
		expect(result).toEqual({ consumed: true });
		// Resolved means moved: the process follows the session, and the command confirms the move.
		expect(manager.cwd).toBe(target);
		expect(getProjectDir()).toBe(path.resolve(target));
		// The command is the one party that shows the failure: once, in its output, and not as a session notice.
		expect(output).toEqual([failure, `Moved to ${target}.`]);
		expect(notices).toEqual([]);
	});

	it("reports a move that rejected as failed, and leaves the process where it was", async () => {
		const { runtime, manager, output, notices } = headlessRuntime(source, new Error("MOVE REWRITE BLOCKED"));

		const result = await executeAcpBuiltinSlashCommand(`/move ${target}`, runtime);

		expect(result).toEqual({ consumed: true, failed: true });
		expect(output).toEqual(["Move failed: MOVE REWRITE BLOCKED"]);
		expect(manager.cwd).toBe(source);
		expect(getProjectDir()).toBe(projectDirBefore);
		expect(notices).toEqual([]);
	});
});
