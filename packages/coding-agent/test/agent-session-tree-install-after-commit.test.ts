/**
 * A `/tree` move commits when the leaf moves. A step after that can still fail (the record the move writes once the
 * leaf is on the branch, as a branch summary's is; the shell writers' hand-over to the branch; the load of the secrets
 * the branch references), and `navigateTree` rejects with that failure. The session runs on the branch the leaf moved
 * to all the same, so the agent's conversation must be that branch's: the next request, and every request built from
 * `session.messages`, must not send the turns of the branch the leaf left.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { BashRunner, type BashSessionTransition } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
	fault?.();
	const navigated = await session.navigateTree(keptReply).then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	vi.restoreAllMocks();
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
		branch,
	};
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
				// conversation of the branch the leaf left, and the next request sent that branch's turns.
				expect(moved).toEqual({
					navigated: FAULT,
					leaf: true,
					branchKeepsTurn: true,
					conversationSendsLeftTurn: false,
					nextRequestSendsLeftTurn: false,
					nextRequestSendsKeptTurn: true,
				});
				expect(conversationIsBranch).toEqual(branch);
			} finally {
				await ctx.cleanup();
			}
		},
	);
});
