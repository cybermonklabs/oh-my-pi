/**
 * The session transitions runtime-init gives an extension's command context, in the print and RPC hosts
 * (`initializeExtensions`).
 *
 * - `newSession({ setup })`: the setup runs after the new session committed, so its throw cannot undo the move: the
 *   call resolves as started, and its failure is reported once beside the session's own.
 * - Without `showFailuresAfterCommit` (RPC, print's JSON mode), the session reports each failure after the commit as an
 *   `error` notice.
 * - With it (print's text mode), each action passes its transition a FailuresAfterCommit and shows its messages once,
 *   after the transition, and the session emits no notice for them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { failureAfterCommitMessage } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { COMMITTED_STEP_FAILURE, createFileSession, failStepAfterCommit } from "./helpers/failure-after-commit-session";
import { A_LATER, A_WHOLE, B_TEXT, writeJournal } from "./helpers/transition-journals";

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

describe("initializeExtensions with showFailuresAfterCommit: each transition's failures go to the host once", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	/** Each call the host got, with its messages. */
	let shown: string[][];
	/** The session's notices that name a failure these rows inject. */
	let notices: string[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@omp-runtime-init-host-");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		await sessionManager.ensureOnDisk();
		session = createFileSession(sessionManager, tempDir.path());
		shown = [];
		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			mode: "print",
			showFailuresAfterCommit: messages => {
				shown.push([...messages]);
			},
		});
		notices = [];
		session.subscribe(event => {
			if (event.type !== "notice") return;
			if (event.message.includes(COMMITTED_STEP_FAILURE) || event.message.includes(SETUP_FAILURE)) {
				notices.push(`${event.level}: ${event.message}`);
			}
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose();
		tempDir.removeSync();
	});

	function context() {
		const runner = session.extensionRunner;
		if (!runner) throw new Error("Expected the session's extension runner");
		return runner.createCommandContext();
	}

	function failure(moved: string, transition: string, cause = COMMITTED_STEP_FAILURE): string {
		return failureAfterCommitMessage(moved, transition, new Error(cause));
	}

	/** Opens conversation A (two turns) with no fault armed, and returns the entry of its later turn. */
	async function openA(): Promise<string> {
		const source = await writeJournal(path.join(tempDir.path(), "source"), tempDir.path(), A_WHOLE);
		await session.switchSession(source);
		const later = session.getUserMessagesForBranching().find(message => message.text === A_LATER);
		if (!later) throw new Error("Expected the later turn among the branch points");
		return later.entryId;
	}

	it("newSession shows the session's failure and the setup's together, once", async () => {
		failStepAfterCommit();

		const result = await context().newSession({
			setup: async () => {
				throw new Error(SETUP_FAILURE);
			},
		});

		const started = `Started new session ${session.sessionId}`;
		expect(result).toEqual({ cancelled: false });
		expect(shown).toEqual([[failure(started, "new session"), failure(started, "new session", SETUP_FAILURE)]]);
		expect(notices).toEqual([]);
	});

	it("branch shows its failure once", async () => {
		const entryId = await openA();
		failStepAfterCommit();

		const result = await context().branch(entryId);

		expect(result).toEqual({ cancelled: false });
		expect(shown).toEqual([[failure(`Branched into session ${session.sessionId}`, "branch")]]);
		expect(notices).toEqual([]);
	});

	it("navigateTree shows its failure once", async () => {
		const entryId = await openA();
		failStepAfterCommit();

		const result = await context().navigateTree(entryId);

		expect(result).toEqual({ cancelled: false });
		expect(shown).toEqual([[failure("Moved to another point of the session tree", "navigation")]]);
		expect(notices).toEqual([]);
	});

	it("switchSession shows its failure once", async () => {
		const target = await writeJournal(path.join(tempDir.path(), "target"), tempDir.path(), [B_TEXT]);
		failStepAfterCommit();

		const result = await context().switchSession(target);

		expect(result).toEqual({ cancelled: false });
		expect(shown).toEqual([[failure(`Switched to session ${session.sessionId}`, "switch")]]);
		expect(notices).toEqual([]);
	});

	it("reload shows its failure once", async () => {
		await openA();
		failStepAfterCommit();

		await context().reload();

		expect(shown).toEqual([[failure("Reloaded the session", "reload")]]);
		expect(notices).toEqual([]);
	});

	it("control: a transition whose steps all succeed shows nothing", async () => {
		const result = await context().newSession();

		expect(result).toEqual({ cancelled: false });
		expect(shown).toEqual([]);
		expect(notices).toEqual([]);
	});
});
