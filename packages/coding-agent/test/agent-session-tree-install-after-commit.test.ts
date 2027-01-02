/**
 * A `/tree` move commits when the leaf moves. A step after that can still fail (the record the move writes once the
 * leaf is on the branch, as a branch summary's is; the shell writers' hand-over to the branch; the load of the secrets
 * the branch references), and `navigateTree` rejects with that failure. The session runs on the branch the leaf moved
 * to all the same, so the agent's conversation must be that branch's: the next request, and every request built from
 * `session.messages`, must not send the turns of the branch the leaf left. The secrets that branch references are
 * loaded, the move's summary work ends, and a run that goes on without a prompt still gets the active modes'
 * instructions, as after a move that completes. A move that a hook runs inside another, awaited or not, leaves the
 * outer move its own summary work, and no summary work stays live once both moves have settled. A prompt submitted,
 * or a peer's message that arrives, after the leaf moved and before the move installed the branch's history
 * waits for that history and sends it. A retry asked for just before the move sends no request with the history of
 * the branch the leaf left. When neither the move nor its adoption of the branch can read the branch's history, the
 * leaf goes back to the branch it left, whose history a prompt that waited then sends.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { BashRunner, type BashSessionTransition } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { PLAN_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { createTestSession, type TestSessionContext, userMsg } from "./utilities";

const FAULT = "STEP-AFTER-THE-COMMIT-FAILED";
const KEPT = "KEPT-PROMPT";
const LEFT = "LEFT-PROMPT";
const QUEUED = "QUEUED-FOLLOW-UP";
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

/**
 * A `session_before_tree` hook starts a move of its own without awaiting it, and the inner move's hook holds it. The
 * outer hook then cancels the outer move, after the inner move ended when `innerEndsFirst`; else the inner move's hook
 * cancels it only once the outer move has returned. Once both have settled, an abort and a project move read what
 * summary work is still live.
 */
async function unawaitedInnerMove(innerEndsFirst: boolean) {
	let hookRuns = 0;
	let keptReply = "";
	let outerSignal: AbortSignal | undefined;
	let innerRun: Promise<string> | undefined;
	const innerEntered = Promise.withResolvers<AbortSignal | undefined>();
	const innerRelease = Promise.withResolvers<void>();
	const extensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_before_tree",
		emitBeforeAgentStart: async () => undefined,
		emit: async (event: { type: string; signal?: AbortSignal }) => {
			if (event.type !== "session_before_tree") return undefined;
			if (++hookRuns > 1) {
				innerEntered.resolve(event.signal);
				await innerRelease.promise;
				return { cancel: true };
			}
			outerSignal = event.signal;
			innerRun = ctx.session.navigateTree(keptReply).then(
				result => (result.cancelled ? "cancelled" : "moved"),
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			await innerEntered.promise;
			if (innerEndsFirst) {
				innerRelease.resolve();
				await innerRun;
			}
			return { cancel: true };
		},
	} as unknown as ExtensionRunner;
	const ctx = await createTestSession({ inMemory: true, extensionRunner });
	try {
		await ctx.session.prompt(KEPT);
		await ctx.session.waitForIdle();
		keptReply = ctx.sessionManager.getLeafId() ?? "";
		await ctx.session.prompt(LEFT);
		await ctx.session.waitForIdle();
		const outer = await ctx.session.navigateTree(keptReply).then(
			result => (result.cancelled ? "cancelled" : "moved"),
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		innerRelease.resolve();
		const inner = await innerRun;
		const innerSignal = await innerEntered.promise;
		ctx.session.abortBranchSummary();
		const projectMove = await ctx.session.awaitProjectMoveSafePoint(new AbortController().signal).then(
			() => "safe",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		return {
			outer,
			inner,
			endedOuterSummaryAborted: outerSignal?.aborted,
			endedInnerSummaryAborted: innerSignal?.aborted,
			projectMove,
		};
	} finally {
		await ctx.cleanup();
	}
}

/**
 * Two turns, then a move back to the first turn's reply whose load of the secrets that branch references is held
 * open, after `fault` fails a step before that load or in a move that completes. A prompt is submitted while the load
 * is held; the load is then released, and the prompt's request is read.
 */
async function promptWhileMoveLoadsSecrets(fault: (() => void) | undefined) {
	const ctx = await createTestSession({ inMemory: true });
	try {
		const { session, sessionManager, backend } = ctx;
		await session.prompt(KEPT);
		await session.waitForIdle();
		const keptReply = sessionManager.getLeafId();
		if (!keptReply) throw new Error("Expected the first turn's reply on the branch");
		await session.prompt(LEFT);
		await session.waitForIdle();
		fault?.();
		const loadEntered = Promise.withResolvers<void>();
		const loadRelease = Promise.withResolvers<void>();
		const load = SessionSecrets.prototype.load;
		spyOn(SessionSecrets.prototype, "load").mockImplementation(async function (
			this: SessionSecrets,
			...args: Parameters<SessionSecrets["load"]>
		) {
			loadEntered.resolve();
			await loadRelease.promise;
			return load.apply(this, args);
		});
		const navigated = session.navigateTree(keptReply).then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await loadEntered.promise;
		const inputHeld = session.isInputBlocked;
		const prompted = session.prompt(NEXT).then(
			() => "sent",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		// Turns of the event loop: a prompt that the move does not hold goes on towards its request meanwhile.
		for (let turn = 0; turn < 20; turn++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}
		const sentWhileLoading = backend.calls.some(call =>
			said(call.context.messages).some(text => text.includes(NEXT)),
		);
		loadRelease.resolve();
		const moved = await navigated;
		vi.restoreAllMocks();
		const prompt = await prompted;
		await session.waitForIdle();
		const request = backend.calls.findLast(call => said(call.context.messages).some(text => text.includes(NEXT)));
		const sent = request ? said(request.context.messages) : [];
		return {
			navigated: moved,
			inputHeld,
			sentWhileLoading,
			prompt,
			nextRequestSendsLeftTurn: sent.some(text => text.includes(LEFT)),
			nextRequestSendsKeptTurn: sent.some(text => text.includes(KEPT)),
		};
	} finally {
		vi.restoreAllMocks();
		await ctx.cleanup();
	}
}

/**
 * Two turns, then a move back to the first turn's reply whose load of the secrets that branch references is held
 * open, after `fault` fails a step before that load or in a move that completes. A peer's message arrives while the
 * load is held, and the load stays held past the idle delivery window; the load is then released, and the request of
 * the turn the message starts is read.
 */
async function peerMessageWhileMoveLoadsSecrets(fault: (() => void) | undefined) {
	let answered = 0;
	let requested: PromiseWithResolvers<void> | undefined;
	const ctx = await createTestSession({
		inMemory: true,
		reply: () => {
			requested?.resolve();
			return { content: [`scripted reply ${++answered}`], usage: { input: 100, output: 10 } };
		},
	});
	try {
		const { session, sessionManager, backend } = ctx;
		await session.prompt(KEPT);
		await session.waitForIdle();
		const keptReply = sessionManager.getLeafId();
		if (!keptReply) throw new Error("Expected the first turn's reply on the branch");
		await session.prompt(LEFT);
		await session.waitForIdle();
		fault?.();
		const loadEntered = Promise.withResolvers<void>();
		const loadRelease = Promise.withResolvers<void>();
		const load = SessionSecrets.prototype.load;
		spyOn(SessionSecrets.prototype, "load").mockImplementation(async function (
			this: SessionSecrets,
			...args: Parameters<SessionSecrets["load"]>
		) {
			loadEntered.resolve();
			await loadRelease.promise;
			return load.apply(this, args);
		});
		const navigated = session.navigateTree(keptReply).then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await loadEntered.promise;
		const requestsBefore = backend.calls.length;
		const turnRequested = (requested = Promise.withResolvers<void>());
		const delivered = session
			.deliverIrcMessage({ id: "wake-1", from: "Peer", to: MAIN_AGENT_ID, body: "Check the run.", ts: Date.now() })
			.then(
				outcome => outcome,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
		// The session's idle delivery window is a real one-second timer (`IDLE_DELIVERY_WINDOW_MS` in
		// src/session/agent-session.ts): a turn its close would start while the load is held is ruled out only by
		// waiting past it.
		const startedWhileLoading = await Promise.race([
			turnRequested.promise.then(() => true),
			Bun.sleep(1_500).then(() => false),
		]);
		loadRelease.resolve();
		const moved = await navigated;
		vi.restoreAllMocks();
		// Once the load is released, the message starts its turn.
		const turnStarted = await Promise.race([
			turnRequested.promise.then(() => true),
			Bun.sleep(8_000).then(() => false),
		]);
		await session.waitForIdle();
		const request = backend.calls[requestsBefore];
		const sent = request ? said(request.context.messages) : [];
		return {
			delivered: await delivered,
			navigated: moved,
			startedWhileLoading,
			turnStarted,
			requestSendsLeftTurn: sent.some(text => text.includes(LEFT)),
			requestSendsKeptTurn: sent.some(text => text.includes(KEPT)),
		};
	} finally {
		vi.restoreAllMocks();
		await ctx.cleanup();
	}
}

/**
 * Holds each load of the secrets a branch references open until `release()`; `entered` resolves once one waits.
 * `afterRelease` runs as each held load goes on. Undone by `vi.restoreAllMocks()`.
 */
function holdSecretsLoads(afterRelease?: () => void) {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const load = SessionSecrets.prototype.load;
	spyOn(SessionSecrets.prototype, "load").mockImplementation(async function (
		this: SessionSecrets,
		...args: Parameters<SessionSecrets["load"]>
	) {
		entered.resolve();
		await released.promise;
		afterRelease?.();
		return load.apply(this, args);
	});
	return { entered: entered.promise, release: () => released.resolve() };
}

/** The settled value of `promise`, or the message it rejected with. */
function outcomeOf<T>(promise: Promise<T>): Promise<T | string> {
	return promise.then(
		value => value,
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
}

/**
 * A first turn, then a second whose reply fails, then a move back to the first turn's reply whose load of the secrets
 * that branch references is held open, after `fault` fails a step before that load or in a move that completes. A
 * retry is asked for while the load is held; the load is then released, and the requests that follow are read.
 */
async function retryWhileMoveLoadsSecrets(fault: (() => void) | undefined) {
	let answered = 0;
	let failReply = false;
	let requested: PromiseWithResolvers<void> | undefined;
	const ctx = await createTestSession({
		inMemory: true,
		reply: () => {
			requested?.resolve();
			if (failReply) {
				failReply = false;
				return { stopReason: "error", errorMessage: "The model refused to answer." };
			}
			return { content: [`scripted reply ${++answered}`], usage: { input: 100, output: 10 } };
		},
	});
	try {
		const { session, sessionManager, backend } = ctx;
		session.setAutoRetryEnabled(false);
		await session.prompt(KEPT);
		await session.waitForIdle();
		const keptReply = sessionManager.getLeafId();
		if (!keptReply) throw new Error("Expected the first turn's reply on the branch");
		failReply = true;
		await outcomeOf(session.prompt(LEFT));
		await session.waitForIdle();
		const lastMessage = session.messages.at(-1);
		const leftTurnFailed = lastMessage?.role === "assistant" && lastMessage.stopReason === "error";
		fault?.();
		const load = holdSecretsLoads();
		const navigated = outcomeOf(session.navigateTree(keptReply).then(() => "resolved"));
		await load.entered;
		const requestsBefore = backend.calls.length;
		const turnRequested = (requested = Promise.withResolvers<void>());
		const retried = outcomeOf(session.retry());
		// The retry's turn starts on a real one-millisecond timer: a request it would send while the load is held is
		// ruled out only by waiting past it.
		const startedWhileLoading = await Promise.race([
			turnRequested.promise.then(() => true),
			Bun.sleep(250).then(() => false),
		]);
		load.release();
		const moved = await navigated;
		vi.restoreAllMocks();
		const retry = await retried;
		await session.waitForIdle();
		const sent = backend.calls.slice(requestsBefore).map(call => said(call.context.messages));
		return {
			leftTurnFailed,
			navigated: moved,
			startedWhileLoading,
			retried: retry,
			requestsAfterTheMove: sent.length,
			requestSendsLeftTurn: sent.some(texts => texts.some(text => text.includes(LEFT))),
		};
	} finally {
		vi.restoreAllMocks();
		await ctx.cleanup();
	}
}

/**
 * Two turns, then a follow-up queued while the session is idle whose drain fails, which blocks further drains of it
 * until new input. A move back to the first turn's reply holds its load of the secrets that branch references open;
 * a peer's message arrives meanwhile, the load stays held past the idle delivery window and is then released, and the
 * request of the turn the message starts is read.
 */
async function peerMessageBesideBlockedFollowUp() {
	let answered = 0;
	let requested: PromiseWithResolvers<void> | undefined;
	const ctx = await createTestSession({
		inMemory: true,
		reply: () => {
			requested?.resolve();
			return { content: [`scripted reply ${++answered}`], usage: { input: 100, output: 10 } };
		},
	});
	try {
		const { session, sessionManager, backend } = ctx;
		await session.prompt(KEPT);
		await session.waitForIdle();
		const keptReply = sessionManager.getLeafId();
		if (!keptReply) throw new Error("Expected the first turn's reply on the branch");
		await session.prompt(LEFT);
		await session.waitForIdle();
		const agent = session.agent;
		const agentContinue = agent.continue;
		let continueFailures = 0;
		spyOn(agent, "continue").mockImplementation(function (this: typeof agent, ...args) {
			if (continueFailures === 0) {
				continueFailures++;
				return Promise.reject(new Error("The queued follow-up's continuation failed"));
			}
			return agentContinue.apply(this, args);
		});
		agent.followUp(userMsg(QUEUED));
		await session.withQueueDrainPaused(async () => {});
		// Turns of the event loop: the drain the pause's end schedules runs, fails and blocks.
		for (let turn = 0; turn < 50 && continueFailures === 0; turn++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}
		const followUpBlocked = continueFailures === 1 && agent.hasQueuedMessages();
		const load = holdSecretsLoads();
		const navigated = outcomeOf(session.navigateTree(keptReply).then(() => "resolved"));
		await load.entered;
		const requestsBefore = backend.calls.length;
		const turnRequested = (requested = Promise.withResolvers<void>());
		const delivered = outcomeOf(
			session.deliverIrcMessage({
				id: "wake-2",
				from: "Peer",
				to: MAIN_AGENT_ID,
				body: "Check the run.",
				ts: Date.now(),
			}),
		);
		// The session's idle delivery window is a real one-second timer (`IDLE_DELIVERY_WINDOW_MS` in
		// src/session/agent-session.ts): a turn its close would start while the load is held is ruled out only by
		// waiting past it.
		const startedWhileLoading = await Promise.race([
			turnRequested.promise.then(() => true),
			Bun.sleep(1_500).then(() => false),
		]);
		load.release();
		const moved = await navigated;
		// Once the load is released, the message starts its turn, although the follow-up's drain stays blocked.
		const turnStarted = await Promise.race([
			turnRequested.promise.then(() => true),
			Bun.sleep(8_000).then(() => false),
		]);
		vi.restoreAllMocks();
		await session.waitForIdle();
		const request = backend.calls[requestsBefore];
		const sent = request ? said(request.context.messages) : [];
		return {
			followUpBlocked,
			delivered: await delivered,
			navigated: moved,
			startedWhileLoading,
			turnStarted,
			requestSendsLeftTurn: sent.some(text => text.includes(LEFT)),
			requestSendsKeptTurn: sent.some(text => text.includes(KEPT)),
		};
	} finally {
		vi.restoreAllMocks();
		await ctx.cleanup();
	}
}

/**
 * Two turns, then a move back to the first turn's reply whose load of the secrets that branch references is held
 * open, after which the branch's context cannot be built: not by the move, nor by its adoption of the branch after
 * that failure. A prompt is submitted while the load is held; the load is then released.
 */
async function promptWhenTheMoveCannotReadTheBranch() {
	const ctx = await createTestSession({ inMemory: true });
	try {
		const { session, sessionManager, backend } = ctx;
		await session.prompt(KEPT);
		await session.waitForIdle();
		const keptReply = sessionManager.getLeafId();
		if (!keptReply) throw new Error("Expected the first turn's reply on the branch");
		await session.prompt(LEFT);
		await session.waitForIdle();
		let failingBuilds = 0;
		const build = SessionManager.prototype.buildSessionContext;
		spyOn(SessionManager.prototype, "buildSessionContext").mockImplementation(function (
			this: SessionManager,
			...args: Parameters<SessionManager["buildSessionContext"]>
		) {
			if (failingBuilds > 0) {
				failingBuilds--;
				throw new Error(FAULT);
			}
			return build.apply(this, args);
		});
		// The move's own build and the adoption's, which follow the load, both fail.
		const load = holdSecretsLoads(() => {
			failingBuilds = 2;
		});
		const navigated = outcomeOf(session.navigateTree(keptReply).then(() => "resolved"));
		await load.entered;
		const requestsBefore = backend.calls.length;
		const prompted = outcomeOf(session.prompt(NEXT).then(() => "sent"));
		load.release();
		const moved = await navigated;
		const prompt = await prompted;
		vi.restoreAllMocks();
		await session.waitForIdle();
		const request = backend.calls[requestsBefore];
		// The prompts each text holds, in order.
		const prompts = (texts: string[]) => texts.flatMap(text => [KEPT, LEFT, NEXT].filter(p => text.includes(p)));
		const branch = sessionManager.getBranchView().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		return {
			navigated: moved,
			prompt,
			promptsOnTheBranch: prompts(said(branch)),
			promptsTheRequestSends: prompts(request ? said(request.context.messages) : []),
		};
	} finally {
		vi.restoreAllMocks();
		await ctx.cleanup();
	}
}

/**
 * A first turn, then a second whose reply fails, then a Retry asked for just before a move back to the first turn's
 * reply whose load of the secrets that branch references is held open. With `preparing` set, the Retry is still
 * preparing (reading and editing the history it runs again) when the move starts, until the move has had time to
 * reach that load. The load is then released, and the requests that follow are read.
 */
async function retryJustBeforeMove(preparing: boolean) {
	let answered = 0;
	let failReply = false;
	let requested: PromiseWithResolvers<void> | undefined;
	const ctx = await createTestSession({
		inMemory: true,
		reply: () => {
			requested?.resolve();
			if (failReply) {
				failReply = false;
				return { stopReason: "error", errorMessage: "The model refused to answer." };
			}
			return { content: [`scripted reply ${++answered}`], usage: { input: 100, output: 10 } };
		},
	});
	try {
		const { session, sessionManager, backend } = ctx;
		session.setAutoRetryEnabled(false);
		await session.prompt(KEPT);
		await session.waitForIdle();
		const keptReply = sessionManager.getLeafId();
		if (!keptReply) throw new Error("Expected the first turn's reply on the branch");
		failReply = true;
		await outcomeOf(session.prompt(LEFT));
		await session.waitForIdle();
		const lastMessage = session.messages.at(-1);
		const leftTurnFailed = lastMessage?.role === "assistant" && lastMessage.stopReason === "error";
		const preparation = Promise.withResolvers<void>();
		if (preparing) {
			const retry = TurnRecovery.prototype.retry;
			spyOn(TurnRecovery.prototype, "retry").mockImplementation(async function (
				this: TurnRecovery,
				...args: Parameters<TurnRecovery["retry"]>
			) {
				await preparation.promise;
				return retry.apply(this, args);
			});
		}
		const requestsBefore = backend.calls.length;
		const turnRequested = (requested = Promise.withResolvers<void>());
		const retried = outcomeOf(session.retry());
		const load = holdSecretsLoads();
		const navigated = outcomeOf(session.navigateTree(keptReply).then(() => "resolved"));
		if (preparing) {
			await Bun.sleep(50);
			preparation.resolve();
		}
		await load.entered;
		// The retry's turn starts on a real one-millisecond timer: a request it would send while the load is held is
		// ruled out only by waiting past it.
		const startedWhileLoading = await Promise.race([
			turnRequested.promise.then(() => true),
			Bun.sleep(250).then(() => false),
		]);
		load.release();
		const moved = await navigated;
		vi.restoreAllMocks();
		const retry = await retried;
		await session.waitForIdle();
		const sent = backend.calls.slice(requestsBefore).map(call => said(call.context.messages));
		return {
			leftTurnFailed,
			retried: retry,
			navigated: moved,
			startedWhileLoading,
			requestSendsLeftTurn: sent.some(texts => texts.some(text => text.includes(LEFT))),
		};
	} finally {
		vi.restoreAllMocks();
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

	it.each([
		["the inner move ends first", true],
		["the outer move ends first", false],
	] as const)("leaves no summary work live once both moves settle, when %s", async (_label, innerEndsFirst) => {
		// If `projectMove` is a refusal or an ended move's summary took the abort, a move's end left summary work live.
		expect(await unawaitedInnerMove(innerEndsFirst)).toEqual({
			outer: "cancelled",
			inner: "cancelled",
			endedOuterSummaryAborted: false,
			endedInnerSummaryAborted: false,
			projectMove: "safe",
		});
	});
});

describe("a prompt submitted while a /tree move loads the secrets of the branch it moved to", () => {
	it.each([
		["the move completes", undefined, "resolved"],
		["a step before that load fails", faults[0][1], FAULT],
	] as const)("waits for that branch's history and sends it, when %s", async (_label, fault, navigated) => {
		// If `inputHeld` is false and the request sends the left turn, the prompt was built from the conversation of
		// the branch the leaf left.
		expect(await promptWhileMoveLoadsSecrets(fault)).toEqual({
			navigated,
			inputHeld: true,
			sentWhileLoading: false,
			prompt: "sent",
			nextRequestSendsLeftTurn: false,
			nextRequestSendsKeptTurn: true,
		});
	});
});

describe("a peer's message that arrives while a /tree move loads the secrets of the branch it moved to", () => {
	it.each([
		["the move completes", undefined, "resolved"],
		["a step before that load fails", faults[0][1], FAULT],
	] as const)(
		"starts its turn on that branch's history, when %s",
		async (_label, fault, navigated) => {
			// If `startedWhileLoading` is true and the request sends the left turn, the message's turn was built from
			// the conversation of the branch the leaf left.
			expect(await peerMessageWhileMoveLoadsSecrets(fault)).toEqual({
				delivered: "woken",
				navigated,
				startedWhileLoading: false,
				turnStarted: true,
				requestSendsLeftTurn: false,
				requestSendsKeptTurn: true,
			});
		},
		// An idle delivery window of a second, and the turn after the load.
		15_000,
	);
});

describe("a retry asked for while a /tree move loads the secrets of the branch it moved to", () => {
	it.each([
		["the move completes", undefined, "resolved"],
		["a step before that load fails", faults[0][1], FAULT],
	] as const)("reads that branch's history, when %s", async (_label, fault, navigated) => {
		// If `retried` is true and a request sends the left turn, the retry ran the failed turn of the branch the leaf
		// left.
		expect(await retryWhileMoveLoadsSecrets(fault)).toEqual({
			leftTurnFailed: true,
			navigated,
			startedWhileLoading: false,
			retried: false,
			requestsAfterTheMove: 0,
			requestSendsLeftTurn: false,
		});
	});
});

describe("a retry asked for just before a /tree move", () => {
	it.each([
		["has prepared its turn when the move starts", false],
		["is still preparing its turn when the move starts", true],
	] as const)("sends no request with the history the leaf left, when it %s", async (_label, preparing) => {
		// If `startedWhileLoading` is true and a request sends the left turn, the retry's turn ran on the conversation
		// of the branch the leaf left, after the move had moved the leaf.
		expect(await retryJustBeforeMove(preparing)).toEqual({
			leftTurnFailed: true,
			retried: true,
			navigated: "resolved",
			startedWhileLoading: false,
			requestSendsLeftTurn: false,
		});
	});
});

describe("a peer's message that arrives during a /tree move beside a follow-up whose drain failed", () => {
	it(
		"starts its turn once the move installed the branch's history",
		async () => {
			// If `turnStarted` is false, the message waits behind a follow-up whose drain starts no turn.
			expect(await peerMessageBesideBlockedFollowUp()).toEqual({
				followUpBlocked: true,
				delivered: "woken",
				navigated: "resolved",
				startedWhileLoading: false,
				turnStarted: true,
				requestSendsLeftTurn: false,
				requestSendsKeptTurn: true,
			});
		},
		// An idle delivery window of a second during the move, and one after it.
		15_000,
	);
});

describe("a prompt submitted while a /tree move loads the secrets of a branch whose history it then cannot read", () => {
	it("is sent with the history of the branch the leaf left, to which the leaf goes back", async () => {
		// If `promptsOnTheBranch` lacks the left turn while the request sends it, the prompt went out with the history
		// of a branch the leaf is not on.
		expect(await promptWhenTheMoveCannotReadTheBranch()).toEqual({
			navigated: FAULT,
			prompt: "sent",
			promptsOnTheBranch: [KEPT, LEFT, NEXT],
			promptsTheRequestSends: [KEPT, LEFT, NEXT],
		});
	});
});
