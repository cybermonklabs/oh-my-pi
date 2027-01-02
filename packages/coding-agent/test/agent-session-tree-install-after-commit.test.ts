/**
 * A `/tree` move commits when the leaf moves. A step after that can still fail (the record the move writes once the
 * leaf is on the branch, as a branch summary's is; the shell writers' hand-over to the branch; the load of the secrets
 * the branch references), and `navigateTree` rejects with that failure. The session runs on the branch the leaf moved
 * to all the same, so the agent's conversation must be that branch's: the next request, and every request built from
 * `session.messages`, must not send the turns of the branch the leaf left. The secrets that branch references are
 * loaded, the move's summary work ends, and a run that goes on without a prompt still gets the active modes'
 * instructions, as after a move that completes. A move that a hook runs inside another leaves the outer move its own
 * summary work.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { BashRunner, type BashSessionTransition } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { PLAN_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { createTestSession, type TestSessionContext } from "./utilities";

const FAULT = "STEP-AFTER-THE-COMMIT-FAILED";
const KEPT = "KEPT-PROMPT";
const LEFT = "LEFT-PROMPT";
const NEXT = "NEXT-PROMPT";

/** Each step after the commit that the rows fail, and how. Undone by `vi.restoreAllMocks()`. */
const faults: [string, () => void][] = [
	[
		"record written once the leaf moved",
		() => {
			const branch = SessionManager.prototype.branch;
			spyOn(SessionManager.prototype, "branch").mockImplementation(function (this: SessionManager, id: string) {
				branch.call(this, id);
				throw new Error(FAULT);
			});
		},
	],
	[
		"shell writers' hand-over",
		() => {
			const finish = BashRunner.prototype.finishSessionTransition;
			spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
				this: BashRunner,
				transition: BashSessionTransition,
				success: boolean,
			) {
				finish.call(this, transition, success);
				if (success) throw new Error(FAULT);
			});
		},
	],
	[
		"secrets load",
		() => {
			spyOn(SessionSecrets.prototype, "load").mockImplementation(() => Promise.reject(new Error(FAULT)));
		},
	],
];

/** The text of each user and assistant message, in order. */
function said(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user" && message.role !== "assistant") return [];
		const content = message.content;
		if (typeof content === "string") return [content];
		return [content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("")];
	});
}

/** Two turns, then a move to the first turn's reply: the second turn is on the branch the leaf leaves. */
async function moveBackOneTurn(ctx: TestSessionContext, fault: (() => void) | undefined) {
	const { session, sessionManager } = ctx;
	await session.prompt(KEPT);
	await session.agent.waitForIdle();
	const keptReply = sessionManager.getLeafId();
	if (!keptReply) throw new Error("Expected the first turn's reply on the branch");
	await session.prompt(LEFT);
	await session.agent.waitForIdle();
	// Counts each load of the secrets a branch references; the secrets-load fault's own spy is this spy.
	const secretLoads = spyOn(SessionSecrets.prototype, "load");
	fault?.();
	const navigated = await session.navigateTree(keptReply).then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	const loads = secretLoads.mock.calls.length;
	vi.restoreAllMocks();
	// A project move freezes the session only when no work of it is still running, the move's summary work included.
	const projectMove = await session.awaitProjectMoveSafePoint(new AbortController().signal).then(
		() => "safe",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	const branch = said(sessionManager.buildSessionContext().messages);
	const conversation = said(session.messages);
	await session.prompt(NEXT);
	await session.agent.waitForIdle();
	const request = ctx.backend.calls.findLast(call => said(call.context.messages).some(text => text.includes(NEXT)));
	if (!request) throw new Error("Expected the next prompt's request");
	const sent = said(request.context.messages);
	return {
		navigated,
		leaf: sessionManager.getLeafId() === keptReply || sessionManager.getBranch().some(e => e.id === keptReply),
		// The journal's branch holds the kept turn and not the left one: the rows below read the conversation against it.
		branchKeepsTurn: branch.some(text => text.includes(KEPT)) && !branch.some(text => text.includes(LEFT)),
		conversationIsBranch: conversation,
		conversationSendsLeftTurn: conversation.some(text => text.includes(LEFT)),
		nextRequestSendsLeftTurn: sent.some(text => text.includes(LEFT)),
		nextRequestSendsKeptTurn: sent.some(text => text.includes(KEPT)),
		secretLoads: loads,
		projectMove,
		branch,
	};
}

/**
 * Plan mode on, a turn that ran a tool, a second turn, then a move to the first turn's tool result, and a run that
 * goes on from there without a prompt (the one an `ask` re-answer resumes). No stored entry holds plan mode's
 * instructions, so the rebuilt conversation lacks them, and that run restores them, from the history the move replaced,
 * into the conversation its request is built from. With `failSnapshotRecord`, the replacement fails at its first step,
 * the record of the eval-state snapshot the rebuild appends, before the history is replaced, in the move and again in
 * its adoption of the branch.
 */
async function continueAfterMoveToToolResult(failSnapshotRecord: boolean) {
	let answered = 0;
	const ctx = await createTestSession({
		inMemory: true,
		reply: () =>
			++answered === 1
				? { content: [{ type: "toolCall", id: "probe", name: "no_such_tool", arguments: {} }] }
				: { content: [`scripted reply ${answered}`] },
	});
	try {
		const { session, sessionManager, backend } = ctx;
		/** The copies of plan mode's instructions the agent's conversation holds. */
		const planInstructions = () =>
			session.messages.filter(
				message => message.role === "custom" && message.customType === PLAN_MODE_CONTEXT_MESSAGE_TYPE,
			).length;
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		await session.prompt(KEPT);
		await session.waitForIdle();
		await session.prompt(LEFT);
		await session.waitForIdle();
		const toolResult = sessionManager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "toolResult");
		if (!toolResult) throw new Error("Expected the first turn's tool result");
		const heldBeforeMove = planInstructions() > 0;
		if (failSnapshotRecord) {
			spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(() => {
				throw new Error(FAULT);
			});
		}
		const navigated = await session.navigateTree(toolResult.id).then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		vi.restoreAllMocks();
		const heldAfterMove = planInstructions();
		const before = backend.calls.length;
		session.resumeAfterAskReanswer();
		await session.waitForIdle();
		return {
			navigated,
			heldBeforeMove,
			heldAfterMove,
			continuedRequests: backend.calls.length - before,
			// If this is 0, the run after the move went on without plan mode's instructions.
			heldByContinuedRun: planInstructions(),
		};
	} finally {
		await ctx.cleanup();
	}
}

/**
 * A `session_before_tree` hook runs a move of its own, which the hook cancels when it runs for that inner move, and the
 * outer move then summarizes the branch it leaves. With `abortAfterInner`, the hook aborts the branch summary once the
 * inner move has ended, and reads whether the abort reached the outer move's signal.
 */
async function moveAroundInnerMove(abortAfterInner: boolean) {
	let depth = 0;
	let keptReply = "";
	let inner: string | undefined;
	let abortReachedOuter: boolean | undefined;
	const extensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_before_tree",
		emitBeforeAgentStart: async () => undefined,
		emit: async (event: { type: string; signal?: AbortSignal }) => {
			if (event.type !== "session_before_tree") return undefined;
			if (depth > 0) return { cancel: true };
			depth++;
			try {
				inner = await ctx.session.navigateTree(keptReply).then(
					result => (result.cancelled ? "cancelled" : "moved"),
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
			} finally {
				depth--;
			}
			if (abortAfterInner) {
				ctx.session.abortBranchSummary();
				abortReachedOuter = event.signal?.aborted;
			}
			return undefined;
		},
	} as unknown as ExtensionRunner;
	const ctx = await createTestSession({ inMemory: true, extensionRunner });
	try {
		await ctx.session.prompt(KEPT);
		await ctx.session.waitForIdle();
		keptReply = ctx.sessionManager.getLeafId() ?? "";
		await ctx.session.prompt(LEFT);
		await ctx.session.waitForIdle();
		const outer = await ctx.session.navigateTree(keptReply, { summarize: true }).then(
			result =>
				result.cancelled
					? result.aborted
						? "aborted"
						: "cancelled"
					: result.summaryEntry
						? "summarized"
						: "moved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		return { inner, outer, abortReachedOuter };
	} finally {
		await ctx.cleanup();
	}
}

describe("a /tree move whose step after the commit fails", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("installs the branch it moved to and sends it with the next prompt when no step fails (control)", async () => {
		const ctx = await createTestSession({ inMemory: true });
		try {
			const { branch, conversationIsBranch, ...moved } = await moveBackOneTurn(ctx, undefined);
			expect(conversationIsBranch).toEqual(branch);
			expect(moved).toEqual({
				navigated: "resolved",
				leaf: true,
				branchKeepsTurn: true,
				conversationSendsLeftTurn: false,
				nextRequestSendsLeftTurn: false,
				nextRequestSendsKeptTurn: true,
				secretLoads: 1,
				projectMove: "safe",
			});
		} finally {
			await ctx.cleanup();
		}
	});

	it.each(faults)(
		"when the %s fails, installs the branch it moved to and sends it with the next prompt",
		async (_, fault) => {
			const ctx = await createTestSession({ inMemory: true });
			try {
				const { branch, conversationIsBranch, ...moved } = await moveBackOneTurn(ctx, fault);
				// If a row below fails with `conversationSendsLeftTurn` true, the move committed but the agent kept the
				// conversation of the branch the leaf left, and the next request sent that branch's turns. With
				// `secretLoads` 0, the secrets the branch references were not loaded; with `projectMove` a refusal, the
				// move's summary work stayed on after it ended.
				expect(moved).toEqual({
					navigated: FAULT,
					leaf: true,
					branchKeepsTurn: true,
					conversationSendsLeftTurn: false,
					nextRequestSendsLeftTurn: false,
					nextRequestSendsKeptTurn: true,
					secretLoads: 1,
					projectMove: "safe",
				});
				expect(conversationIsBranch).toEqual(branch);
			} finally {
				await ctx.cleanup();
			}
		},
	);

	it("restores plan mode's instructions for a run that goes on without a prompt after the move (control)", async () => {
		expect(await continueAfterMoveToToolResult(false)).toEqual({
			navigated: "resolved",
			heldBeforeMove: true,
			heldAfterMove: 0,
			continuedRequests: 1,
			heldByContinuedRun: 1,
		});
	});

	it("when the eval-state snapshot record fails too, restores plan mode's instructions for a run that goes on without a prompt", async () => {
		expect(await continueAfterMoveToToolResult(true)).toEqual({
			navigated: FAULT,
			heldBeforeMove: true,
			heldAfterMove: 0,
			continuedRequests: 1,
			heldByContinuedRun: 1,
		});
	});
});

describe("a /tree move a hook runs inside another", () => {
	it("leaves the outer move its own summary work when the inner move is cancelled", async () => {
		// If `outer` is an error, the outer move lost its summary signal when the inner move ended.
		expect(await moveAroundInnerMove(false)).toEqual({
			inner: "cancelled",
			outer: "summarized",
			abortReachedOuter: undefined,
		});
	});

	it("lets an abort reach the outer move's summary once the inner move ended", async () => {
		const { inner, abortReachedOuter } = await moveAroundInnerMove(true);
		// If `abortReachedOuter` is false, the inner move's end left no summary work to abort, or the wrong one.
		expect({ inner, abortReachedOuter }).toEqual({ inner: "cancelled", abortReachedOuter: true });
	});
});
