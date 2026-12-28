/**
 * An extension's `newSession({ setup })` in the print and RPC hosts (`initializeExtensions`). The setup runs after the
 * new session committed, so its throw cannot undo the move: the call resolves as started. These hosts show what
 * failed after a transition's commit through the session's `error` notices, so the setup's failure comes as one too,
 * once, beside the session's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { COMMITTED_STEP_FAILURE, createFileSession, failStepAfterCommit } from "./helpers/failure-after-commit-session";

const SETUP_FAILURE = "SETUP-FAILURE";

describe("initializeExtensions: an extension's new session whose setup throws", () => {
	let tempDir: TempDir;
	let session: AgentSession;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@omp-runtime-init-setup-");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		await sessionManager.ensureOnDisk();
		session = createFileSession(sessionManager, tempDir.path());
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose();
		tempDir.removeSync();
	});

	it("resolves as started and reports the setup's failure once, as an error notice", async () => {
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {}, mode: "rpc" });
		const context = session.extensionRunner!.createCommandContext();
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(`${event.level}: ${event.message}`);
		});
		const before = session.sessionId;
		failStepAfterCommit();

		const result = await context.newSession({
			setup: async () => {
				throw new Error(SETUP_FAILURE);
			},
		});

		expect(result).toEqual({ cancelled: false });
		const started = `Started new session ${session.sessionId}`;
		expect(session.sessionId).not.toBe(before);
		// The session's own step and the setup each failed after the commit: one error notice each, nothing twice.
		expect(notices).toEqual([
			`error: ${failureAfterCommitMessage(started, "new session", new Error(COMMITTED_STEP_FAILURE))}`,
			`error: ${failureAfterCommitMessage(started, "new session", new Error(SETUP_FAILURE))}`,
		]);
	});
});
