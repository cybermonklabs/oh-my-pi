/**
 * `omp -p` when a step fails after the commit of a transition an extension command started (`ctx.newSession()`, one
 * of the actions runtime-init gives the command context). Text mode shows the failure once, on stderr, as it shows
 * other errors; JSON mode leaves it to the session's `error` notice, which its event stream carries once. The control:
 * a notice text mode renders (the cost gate's), emitted at the same point, reaches the output once.
 *
 * Moved from the reader's probe (ReadPostCommitAnth), which found text mode showing nothing.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { COST_GATE_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	COMMITTED_STEP_FAILURE,
	createFileSession,
	failStepAfterCommit,
} from "../helpers/failure-after-commit-session";

const CONTROL_NOTICE = "CONTROL-COST-GATE-NOTICE";

describe("print mode: an extension command's /new whose step after the commit fails", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let stdout: string[];
	let stderr: string[];

	function capture(into: string[]): never {
		return ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
			into.push(String(chunk));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") (done as (error?: Error | null) => void)(null);
			return true;
		}) as never;
	}

	function count(output: string[], text: string): number {
		return output.join("").split(text).length - 1;
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@omp-print-commit-");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		await sessionManager.ensureOnDisk();
		session = createFileSession(sessionManager, tempDir.path());
		stdout = [];
		stderr = [];
		spyOn(process.stdout, "write").mockImplementation(capture(stdout));
		spyOn(process.stderr, "write").mockImplementation(capture(stderr));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose().catch(() => {});
		tempDir.removeSync();
	});

	/** Runs `/fresh`, an extension command whose handler starts a new session through its command context. */
	async function runFresh(mode: "json" | "text"): Promise<{ started: unknown; moved: boolean }> {
		const before = session.sessionId;
		let started: unknown;
		spyOn(session, "prompt").mockImplementation(async () => {
			session.emitNotice("warning", CONTROL_NOTICE, COST_GATE_NOTICE_SOURCE);
			failStepAfterCommit();
			const runner = session.extensionRunner;
			if (!runner) throw new Error("Expected the session's extension runner");
			started = await runner.createCommandContext().newSession();
			// An extension command runs here, not in an agent turn.
			return false;
		});
		await runPrintMode(session, { mode, messages: ["/fresh"] });
		return { started, moved: session.sessionId !== before };
	}

	it("text mode shows the failure once, on stderr, as it shows the control notice", async () => {
		const { started, moved } = await runFresh("text");

		expect({
			started,
			moved,
			control: count(stderr, CONTROL_NOTICE),
			onStderr: count(stderr, COMMITTED_STEP_FAILURE),
			onStdout: count(stdout, COMMITTED_STEP_FAILURE),
		}).toEqual({ started: { cancelled: false }, moved: true, control: 1, onStderr: 1, onStdout: 0 });
	}, 30_000);

	it("JSON mode carries the failure once, in its event stream, as it did", async () => {
		const { started, moved } = await runFresh("json");

		expect({
			started,
			moved,
			control: count([...stdout, ...stderr], CONTROL_NOTICE),
			shown: count([...stdout, ...stderr], COMMITTED_STEP_FAILURE),
		}).toEqual({ started: { cancelled: false }, moved: true, control: 1, shown: 1 });
	}, 30_000);
});
