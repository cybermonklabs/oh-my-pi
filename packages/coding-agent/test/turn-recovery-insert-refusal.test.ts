/**
 * A failed turn put back in its place (`RecoveryJournal.appendTurnAt`) before a reply from outside the run that the
 * session already saved: the leaf moves back before the reply, the turn is appended, and the reply is copied back
 * after it. When storage refuses the turn's append, or the copy of the reply, the branch must still hold the saved
 * reply, in the live session and after a reopen, with a later prompt appended after it, and the notice must name the
 * turn that is not saved: the failed turn, which stays off the branch. The control refuses nothing: the turn goes
 * before the reply.
 *
 * Rows from the Sol-family review of wake-run-scope-4 (`mu-journal-loss.test.ts`), with the real `TurnRecovery` and a
 * file-backed `SessionManager`.
 */
import { expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { journalPlace, TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";

const INPUT = "Analyze the invoice.";
const REPLY = "Already saved: the invoice has been paid.";
const FAILED = "The provider returned 503.";
const NEXT = "Next input after the recovery attempt.";
const APPEND_REFUSAL = "Storage refused the recovery append.";
const COPY_REFUSAL = "Storage refused to replay the old branch suffix.";

function failedTurn(): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		api: "anthropic-messages",
		content: [],
		stopReason: "error",
		errorMessage: FAILED,
		timestamp: 101,
		turnId: crypto.randomUUID(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/** The branch's user prompts and assistant turns, each as its text (a failed turn as its error). */
function read(manager: SessionManager): string[] {
	return manager.getBranch().flatMap(entry => {
		if (entry.type !== "message") return [];
		const { message } = entry;
		if (message.role === "user" && typeof message.content === "string") return [message.content];
		if (message.role !== "assistant") return [];
		return [
			message.errorMessage ?? message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join(""),
		];
	});
}

async function insert(fault: "none" | "append" | "copy") {
	using dir = TempDir.createSync("@omp-turn-recovery-insert-refusal-");
	const manager = SessionManager.create(dir.path(), dir.path());
	const notices: string[] = [];
	let attempts = 0;
	const host = {
		sessionManager: manager,
		waitForSessionMessagePersistence: async () => {},
		persistedAssistantEntryId: () => undefined,
		sessionMessageAlreadyPersisted: () => false,
		appendSessionMessage: (message: AssistantMessage) => {
			attempts++;
			if (fault === "append") throw new Error(APPEND_REFUSAL);
			manager.appendMessage(message);
		},
		withBashBranchTransition: <T>(operation: () => T) => operation(),
		emitSessionEvent: async (event: { type: string; message?: string }) => {
			if (event.type === "notice" && event.message) notices.push(event.message);
		},
	};
	const recovery = new TurnRecovery(
		host as unknown as TurnRecoveryHost,
		{ deferFallbackChainValidation: true },
		manager,
	);
	const refusedCopy =
		fault === "copy"
			? vi.spyOn(manager, "appendEntryCopies").mockImplementation(() => {
					throw new Error(COPY_REFUSAL);
				})
			: undefined;
	try {
		manager.appendMessage({ role: "user", content: INPUT, timestamp: 100 });
		const failed = failedTurn();
		recovery.noteUnwrittenEmptyTurn(failed);
		manager.appendMessage({
			...failedTurn(),
			content: [{ type: "text", text: REPLY }],
			timestamp: 102,
			stopReason: "stop",
			errorMessage: undefined,
		});
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("The row needs a session file to reopen");
		const before = read(manager);
		let thrown: string | undefined;
		try {
			const guard = { owns: () => true, place: journalPlace(recovery.storedBranchEnd()) };
			await recovery.persistRunTerminalTurn(structuredClone(failed), guard);
		} catch (error) {
			thrown = error instanceof Error ? error.message : String(error);
		}
		const active = read(manager);
		const refusals = refusedCopy?.mock.calls.length ?? 0;
		refusedCopy?.mockRestore();
		manager.appendMessage({ role: "user", content: NEXT, timestamp: 103 });
		await manager.flush();
		const reopened = await SessionManager.open(file, dir.path());
		try {
			return { before, active, reopened: read(reopened), attempts, refusals, notices, thrown };
		} finally {
			await reopened.close();
		}
	} finally {
		refusedCopy?.mockRestore();
		await manager.close();
	}
}

it("puts the failed turn before the saved reply when nothing is refused (control)", async () => {
	expect(await insert("none")).toEqual({
		before: [INPUT, REPLY],
		active: [INPUT, FAILED, REPLY],
		reopened: [INPUT, FAILED, REPLY, NEXT],
		attempts: 1,
		refusals: 0,
		notices: [],
		thrown: undefined,
	});
});

for (const [fault, refusal] of [
	["append", APPEND_REFUSAL],
	["copy", COPY_REFUSAL],
] as const) {
	it(`keeps the saved reply on the branch, live and reopened, when the ${fault} is refused`, async () => {
		const result = await insert(fault);
		expect(result).toEqual({
			before: [INPUT, REPLY],
			active: [INPUT, REPLY],
			reopened: [INPUT, REPLY, NEXT],
			attempts: 1,
			refusals: fault === "copy" ? 1 : 0,
			// The run's end tells the user, and names only the turn it did not save.
			notices: [
				`The run ended, but the session could not write to its saved conversation (${refusal}). So it did not save the failed turn (${FAILED}).`,
			],
			thrown: undefined,
		});
	});
}
